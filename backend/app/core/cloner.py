import os
import re
import shutil
import zipfile
import subprocess
import logging
from pathlib import Path
from typing import Optional, Dict, Any, List
from fastapi import HTTPException
from urllib.parse import urlparse, urlunparse

from app.core.security import ALLOWED_REPO_DIR, sanitize_name

logger = logging.getLogger("codegraph.cloner")

MAX_REPO_SIZE_MB = int(os.getenv("MAX_REPO_SIZE_MB", "50"))
MAX_REPO_FILE_COUNT = int(os.getenv("MAX_REPO_FILE_COUNT", "1000"))

def verify_repo_limits(target_dir: Path) -> None:
    """Enforces repository size cap (50MB) and file count cap (1000 files) per Item 7."""
    total_size = 0
    file_count = 0
    max_bytes = MAX_REPO_SIZE_MB * 1024 * 1024

    for root, dirs, files in os.walk(target_dir):
        for f in files:
            fp = Path(root) / f
            try:
                size = fp.stat().st_size
                total_size += size
                if ".git" not in root.split(os.sep):
                    file_count += 1
            except OSError:
                continue

            if total_size > max_bytes:
                shutil.rmtree(target_dir, ignore_errors=True)
                raise HTTPException(
                    status_code=413,
                    detail=f"Repository exceeds maximum allowed size ({MAX_REPO_SIZE_MB}MB). Operation aborted for safety."
                )
            if file_count > MAX_REPO_FILE_COUNT:
                shutil.rmtree(target_dir, ignore_errors=True)
                raise HTTPException(
                    status_code=413,
                    detail=f"Repository exceeds maximum allowed file count ({MAX_REPO_FILE_COUNT} files). Operation aborted for safety."
                )


def sanitize_git_url(url: str, token: Optional[str] = None) -> str:
    """
    Validates and formats Git URL. Optionally injects auth token for private repos.
    """
    url = url.strip()
    if not (url.startswith("https://") or url.startswith("http://") or url.startswith("git@")):
        raise HTTPException(status_code=400, detail="Invalid Git URL. Must start with https://, http://, or git@")

    # Prevent command injection in arguments
    if any(char in url for char in [";", "&", "|", "`", "$", "\n", "\r", " "]):
        raise HTTPException(status_code=400, detail="Disallowed characters in Git URL.")

    if token and url.startswith("https://"):
        parsed = urlparse(url)
        # Inject token into URL e.g. https://oauth2:TOKEN@github.com/...
        netloc = f"oauth2:{token}@{parsed.hostname}"
        if parsed.port:
            netloc += f":{parsed.port}"
        url = urlunparse((parsed.scheme, netloc, parsed.path, parsed.params, parsed.query, parsed.fragment))

    return url

def infer_repo_name_from_url(url: str) -> str:
    """Extracts default repository name from Git URL."""
    clean_url = url.split("?")[0].rstrip("/")
    if clean_url.endswith(".git"):
        clean_url = clean_url[:-4]
    name = clean_url.split("/")[-1].split(":")[-1]
    return sanitize_name(name) if name else "ClonedRepo"

def clone_git_repo(
    git_url: str,
    repo_name: Optional[str] = None,
    branch: Optional[str] = None,
    token: Optional[str] = None,
    full_history: bool = True,
) -> Path:
    """
    Clones a remote Git repository into the sandboxed repos directory.
    Uses subprocess with direct argument list (no shell injection).

    full_history: by default clone the COMPLETE history. The Git Hotspots / churn
    analysis (`git rev-list --count`) needs the real commit history to be meaningful;
    a shallow clone (`--depth 1`) makes every file report churn=1 and breaks hotspots.
    Set full_history=False only for very large repos where analysis is not required.
    """
    safe_url = sanitize_git_url(git_url, token=token)
    if not repo_name:
        repo_name = infer_repo_name_from_url(git_url)
    clean_name = sanitize_name(repo_name)

    target_dir = ALLOWED_REPO_DIR / clean_name
    try:
        target_dir.parent.mkdir(parents=True, exist_ok=True)
        # Never silently delete an existing workspace.  Apart from losing user
        # changes, a root-owned directory caused git to later emit the opaque
        # exit-128 "destination exists" failure seen by the UI.
        if target_dir.exists():
            raise HTTPException(
                status_code=409,
                detail=(
                    f"Repository workspace '{clean_name}' already exists. "
                    "Choose a different project name, or reindex the existing project instead of cloning over it."
                ),
            )
    except PermissionError as pe:
        raise HTTPException(
            status_code=500,
            detail=(
                f"Permission denied on repository workspace ({ALLOWED_REPO_DIR}): {pe}. "
                "The repositories bind mount must be owned by the API container user (UID 1000). "
                "Run the repo_permissions Compose service; do not use world-writable chmod 777."
            )
        )

    cmd = ["git", "-c", "core.quotepath=false", "clone"]
    if not full_history:
        cmd.extend(["--depth", "1"])
    if branch:
        clean_branch = re.sub(r"[^a-zA-Z0-9_\-\./]", "", branch)
        cmd.extend(["--branch", clean_branch])
    
    cmd.extend([safe_url, str(target_dir)])

    try:
        result = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=1200 if full_history else 180, # full history can be large; allow 20 min
            check=True
        )
    except subprocess.CalledProcessError as e:
        err_msg = (e.stderr or e.stdout or "git returned exit code 128").strip()
        err_msg = err_msg.replace(token, "***") if token else err_msg
        logger.error("Git clone failed for '%s': %s", clean_name, err_msg)
        if "permission denied" in err_msg.lower():
            err_msg += (
                " -> The repository bind mount is not writable by the API container user. "
                "Run the repo_permissions Compose service (it assigns UID 1000 ownership); do not use chmod 777."
            )
        elif "already exists" in err_msg.lower() or "not an empty directory" in err_msg.lower():
            err_msg += " -> Choose a different project name or reindex the existing workspace."
        elif any(marker in err_msg.lower() for marker in ("could not resolve host", "connection timed out", "failed to connect", "proxy")):
            err_msg += " -> Check the container's HTTP_PROXY/HTTPS_PROXY configuration and GitHub network access."
        raise HTTPException(status_code=500, detail=f"Git clone failed: {err_msg}")
    except subprocess.TimeoutExpired:
        raise HTTPException(status_code=504, detail="Git clone timed out after 3 minutes.")

    verify_repo_limits(target_dir)
    return target_dir

def decode_zip_filename(raw_name: str, flag_bits: int) -> str:
    """
    Recovers proper UTF-8 or Windows CP1256 (Persian/Arabic) filenames from ZIP archives.
    When bit 11 (0x800) is unset, standard ZIP decodes raw bytes using CP437.
    """
    if flag_bits & 0x800:
        return raw_name

    try:
        raw_bytes = raw_name.encode("cp437")
    except UnicodeEncodeError:
        return raw_name

    for enc in ("utf-8", "cp1256", "utf-8-sig", "latin-1"):
        try:
            return raw_bytes.decode(enc)
        except (UnicodeDecodeError, UnicodeEncodeError):
            continue

    return raw_name

def extract_safe_zip(zip_path: Path, repo_name: str) -> Path:
    """
    Safely extracts a ZIP archive into the sandboxed repository folder,
    preserving non-ASCII and Persian filenames and protecting against Zip Slip.
    """
    clean_name = sanitize_name(repo_name)
    target_dir = ALLOWED_REPO_DIR / clean_name
    try:
        target_dir.parent.mkdir(parents=True, exist_ok=True)
        if target_dir.exists():
            shutil.rmtree(target_dir, ignore_errors=True)
        target_dir.mkdir(parents=True, exist_ok=True)
    except PermissionError as pe:
        raise HTTPException(
            status_code=500,
            detail=(
                f"Permission denied on repository workspace ({ALLOWED_REPO_DIR}): {pe}. "
                "Run the repo_permissions Compose service; do not use world-writable chmod 777."
            )
        )

    target_resolved = target_dir.resolve()

    with zipfile.ZipFile(zip_path, "r") as zf:
        for member in zf.infolist():
            decoded_filename = decode_zip_filename(member.filename, member.flag_bits)
            # Normalize path separators (handle Windows backslashes)
            norm_path = decoded_filename.replace("\\", "/").strip("/")
            if not norm_path or ".." in norm_path.split("/"):
                continue

            extracted_path = (target_dir / norm_path).resolve()
            # Zip Slip check: ensure extracted path does not escape sandbox
            if not str(extracted_path).startswith(str(target_resolved)):
                raise HTTPException(status_code=400, detail="Malicious ZIP detected (Zip Slip vulnerability).")

            if member.is_dir() or decoded_filename.endswith("/"):
                extracted_path.mkdir(parents=True, exist_ok=True)
            else:
                extracted_path.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(member) as src_file, open(extracted_path, "wb") as dst_file:
                    shutil.copyfileobj(src_file, dst_file)

    verify_repo_limits(target_dir)
    return target_dir


def _strip_url_credentials(url: str) -> str:
    """Removes embedded username/token from an HTTPS Git URL before returning to clients."""
    raw = (url or "").strip()
    if raw.startswith("https://") or raw.startswith("http://"):
        parsed = urlparse(raw)
        if parsed.username or parsed.password:
            netloc = parsed.hostname or ""
            if parsed.port:
                netloc += f":{parsed.port}"
            return urlunparse((parsed.scheme, netloc, parsed.path, parsed.params, parsed.query, parsed.fragment))
    return raw


def _run_git(repo_dir: Path, args: List[str], timeout: int = 60, mask_secret: Optional[str] = None) -> subprocess.CompletedProcess:
    """Runs a git subprocess safely without shell=True and masks secrets on failure."""
    cmd = ["git", "-c", "core.quotepath=false"] + args
    try:
        return subprocess.run(
            cmd,
            cwd=str(repo_dir),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            check=True,
        )
    except subprocess.CalledProcessError as e:
        err = (e.stderr or e.stdout or "git command failed").strip()
        if mask_secret:
            err = err.replace(mask_secret, "***")
        raise RuntimeError(err) from e


def get_git_repo_status(repo_dir: Path) -> Dict[str, Any]:
    """Returns git status, current branch, sanitized origin URL, and changed files for a workspace."""
    if not repo_dir.exists() or not (repo_dir / ".git").exists():
        return {
            "is_git_repo": False,
            "remote_url": "",
            "branch": "main",
            "changed_files": [],
            "changed_count": 0,
            "has_changes": False,
        }

    branch = "main"
    try:
        br_proc = _run_git(repo_dir, ["rev-parse", "--abbrev-ref", "HEAD"])
        branch = br_proc.stdout.strip() or "main"
    except RuntimeError:
        pass

    remote_url = ""
    try:
        rm_proc = _run_git(repo_dir, ["remote", "get-url", "origin"])
        remote_url = _strip_url_credentials(rm_proc.stdout.strip())
    except RuntimeError:
        pass

    changed_files: List[Dict[str, str]] = []
    try:
        st_proc = _run_git(repo_dir, ["status", "--porcelain"])
        for line in st_proc.stdout.splitlines():
            if len(line) >= 4:
                code = line[:2].strip() or "M"
                file_path = line[3:].strip()
                changed_files.append({"status": code, "path": file_path})
    except RuntimeError:
        pass

    return {
        "is_git_repo": True,
        "remote_url": remote_url,
        "branch": branch,
        "changed_files": changed_files,
        "changed_count": len(changed_files),
        "has_changes": len(changed_files) > 0,
    }


def push_git_repo(
    repo_dir: Path,
    commit_message: str = "fix: apply Preflight automated fixes",
    branch: Optional[str] = None,
    token: Optional[str] = None,
    remote_url: Optional[str] = None,
    author_name: Optional[str] = None,
    author_email: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Stages, commits (if changes exist), and pushes a cloned repository back to GitHub/Git remote.
    Never writes the PAT token to .git/config on disk.
    """
    if not repo_dir.exists():
        raise HTTPException(status_code=404, detail="Repository workspace not found.")

    clean_token = (token or "").strip() or None
    is_git = (repo_dir / ".git").exists()

    if not is_git:
        if not remote_url:
            raise HTTPException(
                status_code=400,
                detail="This workspace was not cloned from Git. Provide a GitHub repository URL to initialize and push.",
            )
        _run_git(repo_dir, ["init"])
        clean_remote = sanitize_git_url(remote_url)
        _run_git(repo_dir, ["remote", "add", "origin", clean_remote])

    target_remote = (remote_url or "").strip()
    if not target_remote:
        try:
            target_remote = _run_git(repo_dir, ["remote", "get-url", "origin"]).stdout.strip()
        except RuntimeError:
            raise HTTPException(status_code=400, detail="No Git 'origin' remote configured. Provide a GitHub URL.")

    push_url = sanitize_git_url(target_remote, token=clean_token)
    display_remote = _strip_url_credentials(target_remote)

    target_branch = re.sub(r"[^a-zA-Z0-9_\-\./]", "", (branch or "").strip())
    if not target_branch:
        try:
            target_branch = _run_git(repo_dir, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.strip()
        except RuntimeError:
            target_branch = "main"
    if target_branch == "HEAD" or not target_branch:
        target_branch = "main"

    _run_git(repo_dir, ["add", "-A"])

    has_staged = False
    try:
        _run_git(repo_dir, ["diff", "--cached", "--quiet"])
    except RuntimeError:
        has_staged = True

    committed = False
    if has_staged:
        msg = (commit_message or "fix: apply Preflight automated fixes").strip()[:300]
        name = (author_name or "Preflight Bot").strip()
        email = (author_email or "preflight-bot@users.noreply.github.com").strip()
        try:
            _run_git(repo_dir, ["-c", f"user.name={name}", "-c", f"user.email={email}", "commit", "-m", msg])
            committed = True
        except RuntimeError as exc:
            raise HTTPException(status_code=500, detail=f"Git commit failed: {exc}")

    try:
        _run_git(repo_dir, ["push", push_url, f"HEAD:{target_branch}"], timeout=120, mask_secret=clean_token)
    except RuntimeError as exc:
        err_str = str(exc)
        if any(m in err_str.lower() for m in ("authentication failed", "could not read username", "permission to", "403")):
            raise HTTPException(
                status_code=401,
                detail=f"GitHub authentication failed while pushing to {display_remote}. Please provide a valid GitHub Personal Access Token (PAT) with 'repo' scope.",
            )
        raise HTTPException(status_code=500, detail=f"Git push failed: {err_str}")

    commit_hash = ""
    try:
        commit_hash = _run_git(repo_dir, ["rev-parse", "--short", "HEAD"]).stdout.strip()
    except RuntimeError:
        pass

    return {
        "status": "success",
        "branch": target_branch,
        "remote_url": display_remote,
        "committed": committed,
        "commit_hash": commit_hash,
        "message": f"Successfully pushed to {display_remote} ({target_branch}).",
    }
