import os
import time
import re
import json
import logging
import requests
from urllib.parse import urlparse
from typing import Optional, Tuple, List, Dict, Any
from app.core.celery import CELERY_BROKER_URL

logger = logging.getLogger("codegraph.llm")

try:
    import redis
    r_client = redis.from_url(CELERY_BROKER_URL, decode_responses=True)
except Exception:
    r_client = None

def _clean_slashes(url: str) -> str:
    """Removes duplicate slashes in URL while preserving http:// and https://."""
    if not url:
        return ""
    s = str(url).strip().rstrip("/")
    return re.sub(r'(?<!:)/+', '/', s)

KNOWN_PROXY_PORTS = {10808, 10809, 7890, 7891}

def is_known_proxy_port(url_str: str) -> Tuple[bool, Optional[int]]:
    """Checks whether the URL specifies an exact known proxy port (prevents false matches on :78901)."""
    if not url_str:
        return False, None
    try:
        parsed = urlparse(url_str)
        if parsed.port and parsed.port in KNOWN_PROXY_PORTS:
            return True, parsed.port
    except (ValueError, TypeError):
        pass
    m = re.search(r':(\d+)(?:[/?#]|$)', url_str)
    if m:
        try:
            port_num = int(m.group(1))
            if port_num in KNOWN_PROXY_PORTS:
                return True, port_num
        except (ValueError, TypeError):
            pass
    return False, None

DEFAULT_LLM_BASE_URL = os.getenv("CUSTOM_API_BASE_URL") or os.getenv("LLM_BASE_URL") or "https://openrouter.ai/api/v1"
DEFAULT_LLM_MODEL = os.getenv("CUSTOM_API_MODEL") or os.getenv("LLM_MODEL") or "deepseek/deepseek-v4.1-flash"

_MEMORY_LLM_CONFIG = {}

def get_llm_config() -> dict:
    if r_client:
        try:
            config = r_client.get("codegraph_llm_config")
            if config:
                cfg = json.loads(config)
                if cfg.get("base_url"):
                    clean = _clean_slashes(cfg["base_url"])
                    is_proxy, p_num = is_known_proxy_port(clean)
                    if is_proxy and not clean.endswith("/v1"):
                        logger.warning(
                            f"Configured base_url {clean} matches a local proxy port ({p_num}) rather than an inference endpoint."
                        )
                    cfg["base_url"] = clean
                if not cfg.get("model"):
                    cfg["model"] = (os.getenv("LLM_MODEL") or "").strip() or DEFAULT_LLM_MODEL
                if not cfg.get("api_key"):
                    cfg["api_key"] = (os.getenv("CUSTOM_API_KEY") or os.getenv("LLM_API_KEY") or os.getenv("JUDGE_LLM_API_KEY") or os.getenv("OPENAI_API_KEY") or os.getenv("VULTR_INFERENCE_API_KEY") or os.getenv("VULTR_API_KEY") or "").strip()
                    if cfg["api_key"]:
                        cfg["base_url"] = normalize_llm_base_url(DEFAULT_LLM_BASE_URL)
                        cfg["model"] = DEFAULT_LLM_MODEL
                # Auto-sanitize if 20128 was mistakenly placed in http_proxy instead of base_url
                if "20128" in (cfg.get("http_proxy") or ""):
                    if "20128" not in (cfg.get("base_url") or ""):
                        cfg["base_url"] = cfg["http_proxy"]
                    cfg["http_proxy"] = ""

                if not cfg.get("http_proxy"):
                    cfg["http_proxy"] = (os.getenv("HTTP_PROXY") or os.getenv("HTTPS_PROXY") or "").strip()
                return cfg
        except Exception:
            pass
    if _MEMORY_LLM_CONFIG:
        return dict(_MEMORY_LLM_CONFIG)

    raw_env_base = os.getenv("LLM_BASE_URL", DEFAULT_LLM_BASE_URL)
    clean_env_base = _clean_slashes(raw_env_base)
    env_proxy = (os.getenv("HTTP_PROXY") or os.getenv("HTTPS_PROXY") or "").strip()
    is_env_proxy, env_p_num = is_known_proxy_port(clean_env_base)
    if is_env_proxy and not clean_env_base.endswith("/v1"):
        logger.warning(
            f"LLM_BASE_URL {clean_env_base} appears to be a local proxy port ({env_p_num}) rather than an authentic inference endpoint."
        )

    return {
        "base_url": clean_env_base,
        "model": (os.getenv("LLM_MODEL") or "").strip() or DEFAULT_LLM_MODEL,
        "api_key": (os.getenv("CUSTOM_API_KEY") or os.getenv("LLM_API_KEY") or os.getenv("JUDGE_LLM_API_KEY") or os.getenv("OPENAI_API_KEY") or os.getenv("VULTR_INFERENCE_API_KEY") or os.getenv("VULTR_API_KEY") or "").strip(),
        "http_proxy": env_proxy
    }

def set_llm_config(base_url: str, model: str, api_key: str, http_proxy: Optional[str] = None):
    clean_base = _clean_slashes(base_url)
    proxy_val = (http_proxy or "").strip()

    # 9router on port 20128 is an OpenAI-compatible Gateway, not an HTTP forward proxy.
    if "20128" in proxy_val:
        if "20128" not in clean_base:
            clean_base = proxy_val
        proxy_val = ""

    # Proxy port detection: raise an informative error rather than substituting another provider
    is_base_proxy, base_p_num = is_known_proxy_port(clean_base)
    if is_base_proxy and not clean_base.endswith("/v1"):
        raise ValueError(
            f"Base URL '{clean_base}' matches a local proxy port ({base_p_num}). "
            "Every inference call must target an authentic endpoint (such as "
            "https://api.openai.com/v1 or your Custom API endpoint). Please configure your proxy in the HTTP_PROXY "
            "field instead of replacing the inference Base URL."
        )

    norm_base = normalize_llm_base_url(clean_base)
    cfg_data = {
        "base_url": norm_base,
        "model": model or DEFAULT_LLM_MODEL,
        "api_key": api_key,
        "http_proxy": proxy_val
    }
    _MEMORY_LLM_CONFIG.update(cfg_data)
    clear_llm_verification_cache()
    if r_client:
        try:
            r_client.set("codegraph_llm_config", json.dumps(cfg_data))
        except Exception:
            pass

def is_running_in_docker() -> bool:
    """Detect if code is executing inside a Docker container."""
    return os.path.exists("/.dockerenv") or os.path.exists("/run/.containerenv") or os.getenv("DOCKER_CONTAINER") == "true"

def resolve_docker_target_url(url: str) -> str:
    """If running in Docker, map localhost/127.0.0.1 to host.docker.internal to reach host services."""
    if not url:
        return url
    if is_running_in_docker():
        return re.sub(r'^(https?://)(?:localhost|127\.0\.0\.1)(:\d+)?', r'\1host.docker.internal\2', url)
    return url

def _sanitize_docker_proxy_env():
    """If running in Docker, ensure local proxies point to host.docker.internal rather than container loopback."""
    if is_running_in_docker():
        for var in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]:
            val = os.getenv(var)
            if val and ("localhost" in val or "127.0.0.1" in val):
                os.environ[var] = val.replace("localhost", "host.docker.internal").replace("127.0.0.1", "host.docker.internal")
        
        # Ensure NO_PROXY always bypasses host.docker.internal, loopback, and docker network aliases
        required_no_proxy = ["localhost", "127.0.0.1", "host.docker.internal", "neo4j", "redis", "api", "celery_worker", "mcp_server", "frontend", "graphrag_api", "graphrag_worker", "graphrag_mcp", "graphrag_dashboard"]
        for no_var in ["NO_PROXY", "no_proxy"]:
            current = os.getenv(no_var, "")
            parts = [p.strip() for p in current.split(",") if p.strip()]
            for req in required_no_proxy:
                if req not in parts:
                    parts.append(req)
            os.environ[no_var] = ",".join(parts)

def execute_llm_http(method: str, url: str, **kwargs):
    """
    Executes an HTTP request for LLM calls with automatic resilience:
    1. Docker container -> host mapping (localhost/127.0.0.1 -> host.docker.internal)
    2. Local target proxy bypass (host.docker.internal must never route through outbound proxy)
    3. Docker proxy environment sanitization
    4. Proxy bypass retry if proxy connection fails/times out
    5. Meaningful diagnostic message if host refuses connection
    """
    _sanitize_docker_proxy_env()
    target_url = resolve_docker_target_url(url)
    
    # If the target is host machine or container network, NEVER route through external proxy
    is_local_target = any(h in target_url.lower() for h in [
        "host.docker.internal", "localhost", "127.0.0.1", "::1"
    ])
    if is_local_target:
        if "proxies" not in kwargs:
            kwargs["proxies"] = {"http": None, "https": None}
    else:
        if "proxies" not in kwargs:
            cfg = get_llm_config()
            configured_proxy = (cfg.get("http_proxy") or os.getenv("HTTP_PROXY") or os.getenv("HTTPS_PROXY") or "").strip()
            if configured_proxy:
                resolved_proxy = resolve_docker_target_url(configured_proxy)
                kwargs["proxies"] = {"http": resolved_proxy, "https": resolved_proxy}
    
    fn = requests.get if method.lower() == "get" else requests.post
    
    try:
        return fn(target_url, **kwargs)
    except (requests.exceptions.ProxyError, requests.exceptions.ConnectionError, requests.exceptions.Timeout) as first_err:
        err_msg = str(first_err)
        # Check if error is related to proxy, timeout, or connection refused (e.g. [Errno 111])
        is_refusal = any(sig in err_msg for sig in ["Connection refused", "NewConnectionError", "ProxyError", "Read timed out", "timeout", "111", "20128", "RemoteDisconnected", "Connection aborted"])
        
        if is_refusal and kwargs.get("proxies") != {"http": None, "https": None}:
            # Fallback 1: Try without proxy in case of stale/hanging proxy
            no_proxy_kwargs = dict(kwargs)
            no_proxy_kwargs["proxies"] = {"http": None, "https": None}
            try:
                return fn(target_url, **no_proxy_kwargs)
            except Exception:
                pass

            # Fallback 2: If we changed localhost to host.docker.internal, try original URL without proxy
            if target_url != url:
                try:
                    return fn(url, **no_proxy_kwargs)
                except Exception:
                    pass

        # Distinguish read/connect timeouts from connection refusals
        if isinstance(first_err, requests.exceptions.Timeout) or any(sig in err_msg.lower() for sig in ["read timed out", "connect timed out", "timeout"]):
            timeout_val = kwargs.get("timeout", 60)
            explanation = (
                f"{err_msg} - The AI model endpoint reached the server, but timed out after {timeout_val}s waiting for tokens to be generated. "
                "The upstream model or proxy is taking longer than usual to produce a response."
            )
            raise requests.exceptions.Timeout(explanation) from first_err

        # If connection was refused or could not reach host/port
        if any(sig in err_msg for sig in ["Connection refused", "NewConnectionError", "111", "RemoteDisconnected", "Connection aborted", "Failed to establish a new connection"]):
            explanation = (
                f"{err_msg} - "
                "Notice: When running inside Docker, 'localhost' refers to the container itself. "
                "If your proxy or local AI endpoint is on your host machine (port 20128), "
                "make sure 'Allow LAN / Allow connection from LAN' is enabled in your proxy software (e.g. v2ray, Clash) "
                "or configure a valid Custom API endpoint with your API key."
            )
            raise requests.exceptions.ConnectionError(explanation) from first_err
        raise first_err

def normalize_llm_base_url(base_url: str) -> str:
    """Normalize an OpenAI-compatible API base and add /v1 when omitted, cleaning double slashes."""
    normalized = _clean_slashes(base_url)
    parsed = urlparse(normalized)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValueError("LLM base URL must be an absolute http(s) URL.")
    if normalized.endswith("/chat/completions"):
        normalized = normalized[: -len("/chat/completions")]
    if not normalized.endswith("/v1"):
        normalized += "/v1"
    return _clean_slashes(normalized)

_VERIFICATION_CACHE: Dict[str, Any] = {
    "key": "",
    "timestamp": 0.0,
    "result": (False, "")
}

def clear_llm_verification_cache() -> None:
    global _VERIFICATION_CACHE
    _VERIFICATION_CACHE = {"key": "", "timestamp": 0.0, "result": (False, "")}

def verify_llm_connection(timeout: float = 60.0, model: Optional[str] = None, use_cache: bool = True) -> Tuple[bool, str]:
    """
    Deeply checks if the LLM provider is reachable, API key is authenticated,
    and the specified model actually exists and accepts chat completions.
    Returns (True, 'Connected message') or (False, 'Reason message').
    """
    if os.getenv("TESTING") == "1" or os.getenv("MOCK_LLM") == "1":
        return True, "Connected (Test Mode)"

    config = get_llm_config()
    base_url = (config.get("base_url") or "").strip()
    api_key = (config.get("api_key") or "").strip()
    target_model = (model or config.get("model") or "gpt-4o-mini").strip()

    if not base_url:
        return False, "LLM Base URL is not configured. Please set it in Settings."

    # Immediate proxy port sanity check to avoid 45s hanging when user misconfigures Base URL
    parsed_base = urlparse(base_url)
    if (parsed_base.port in KNOWN_PROXY_PORTS or any(f":{p}" in base_url for p in KNOWN_PROXY_PORTS)) and not base_url.endswith("/v1"):
        return False, (
            f"Port {parsed_base.port or 'proxy'} is an HTTP/SOCKS proxy port (e.g. v2rayN/Clash), NOT an OpenAI API endpoint. "
            "Please set API Base URL to your Custom API endpoint (e.g. 'https://api.openai.com/v1') with your API key "
            "and configure the HTTP Proxy field."
        )

    is_local = any(h in base_url.lower() for h in ["localhost", "127.0.0.1", "host.docker.internal", "ollama"])
    if not is_local and not api_key:
        return False, "AI API Key is not configured. Please enter your API key in Settings (⚙️)."

    norm_base = normalize_llm_base_url(base_url)
    cache_key = f"{norm_base}:{target_model}:{api_key[:12]}"
    now = time.time()
    if use_cache and _VERIFICATION_CACHE["key"] == cache_key and (now - _VERIFICATION_CACHE["timestamp"] < 120.0) and _VERIFICATION_CACHE["result"][0]:
        return _VERIFICATION_CACHE["result"]

    try:
        headers = {"Content-Type": "application/json"}
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
            headers["x-api-key"] = api_key

        # 1. Deep Probe: Test actual chat completion with the specific model requested
        probe_payload = {
            "model": target_model,
            "messages": [{"role": "user", "content": "ping"}],
            "max_tokens": 1,
            "stream": False
        }
        
        chat_resp = execute_llm_http("post", f"{norm_base}/chat/completions", headers=headers, json=probe_payload, timeout=timeout)
        
        if chat_resp.ok:
            success_res = (True, f"Verified: Successfully connected and authenticated with model '{target_model}'.")
            _VERIFICATION_CACHE["key"] = cache_key
            _VERIFICATION_CACHE["timestamp"] = now
            _VERIFICATION_CACHE["result"] = success_res
            return success_res

        # Parse provider error message
        err_msg = ""
        try:
            err_json = chat_resp.json()
            if isinstance(err_json, dict):
                if "error" in err_json:
                    err_obj = err_json["error"]
                    if isinstance(err_obj, dict):
                        err_msg = err_obj.get("message") or str(err_obj)
                    else:
                        err_msg = str(err_obj)
                elif "detail" in err_json:
                    err_msg = str(err_json["detail"])
                elif "message" in err_json:
                    err_msg = str(err_json["message"])
        except Exception:
            err_msg = chat_resp.text[:200] if chat_resp.text else ""

        if chat_resp.status_code == 401:
            return False, f"Invalid API Key (HTTP 401 Unauthorized). {err_msg}".strip()

        if chat_resp.status_code == 404:
            if "model" in err_msg.lower() or target_model.lower() in err_msg.lower():
                return False, f"Model '{target_model}' does not exist on provider (HTTP 404): {err_msg}".strip()
            # If the /chat/completions endpoint itself returned 404, probe /models to see if the base URL is wrong
            try:
                models_resp = execute_llm_http("get", f"{norm_base}/models", headers=headers, timeout=5.0)
                if not models_resp.ok:
                    return False, f"Endpoint not found at '{norm_base}' (HTTP 404). Please check API Base URL."
            except Exception:
                pass
            return False, f"Model '{target_model}' not found on provider (HTTP 404): {err_msg or 'Resource not found'}".strip()

        if chat_resp.status_code in (400, 422):
            return False, f"Model '{target_model}' rejected (HTTP {chat_resp.status_code}): {err_msg or 'Unsupported model or invalid parameters.'}".strip()

        if chat_resp.status_code == 403:
            return False, f"Access denied to model '{target_model}' (HTTP 403): {err_msg or 'Check account permissions or model access.'}".strip()

        if chat_resp.status_code == 429:
            return False, f"Rate limited or quota exceeded (HTTP 429): {err_msg or 'Check your provider credits.'}".strip()

        return False, f"Provider error (HTTP {chat_resp.status_code}): {err_msg or chat_resp.text[:150]}".strip()

    except Exception as e:
        return False, f"Cannot connect to AI endpoint: {str(e)}"

def _extract_reasoning_fallback(reasoning_str: Optional[str]) -> Optional[str]:
    """
    When content is empty from a reasoning model (e.g. DeepSeek-R1 / V4.1),
    attempts to extract the actual answer, report, or code block from the reasoning field.
    1. Extracts code blocks (```...```) if present.
    2. Extracts JSON objects ({...}) if present.
    3. Extracts Markdown reports starting with # if present.
    4. NEVER returns raw internal scratchpad monologues.
    """
    if not reasoning_str or not str(reasoning_str).strip():
        return None
    raw = str(reasoning_str).strip()
    clean = re.sub(r'<think>[\s\S]*?</think>', '', raw, flags=re.IGNORECASE).strip()
    if not clean:
        return None

    # Check for markdown code fences (triple or more backticks)
    code_match = re.search(r'(`{3,}[^\n]*\n[\s\S]*?`{3,})', clean)
    if code_match:
        return code_match.group(1).strip()

    # Check for complete JSON object/array
    json_match = re.search(r'(\{[\s\S]*\}|\[[\s\S]*\])', clean)
    if json_match:
        try:
            json.loads(json_match.group(1))
            return json_match.group(1).strip()
        except Exception:
            pass

    # Check for markdown report heading
    md_match = re.search(r'(#+ (?:Preflight|Code Review|Executive Summary|Report)[\s\S]*)', clean, flags=re.IGNORECASE)
    if md_match:
        return md_match.group(1).strip()

    # Never return raw scratchpad monologues
    return None


def _visible_content_to_text(value: Any) -> str:
    """Normalize OpenAI/OpenRouter content strings and content-part arrays."""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, list):
        parts: List[str] = []
        for part in value:
            if isinstance(part, str):
                parts.append(part)
            elif isinstance(part, dict):
                # Providers may return a list of ``{type: text, text: ...}``
                # parts instead of a single message.content string.
                text_part = part.get("text") or part.get("content") or part.get("value")
                if isinstance(text_part, str):
                    parts.append(text_part)
        return "".join(parts).strip()
    return ""


def _extract_content_from_response(response: requests.Response) -> str:
    """Robustly extracts message content from standard JSON or SSE event stream (data: ...), stripping any reasoning tags."""
    text = (response.text or "").strip()
    if not text:
        raise ValueError("LLM endpoint returned an empty response body.")

    # 1. Parse SSE stream if present (data: { ... })
    if "data:" in text:
        content_parts = []
        for line in text.splitlines():
            line = line.strip()
            if not line.startswith("data:"):
                continue
            data_str = line[5:].strip()
            if data_str == "[DONE]":
                break
            try:
                chunk = json.loads(data_str)
                choices = chunk.get("choices") or []
                if choices:
                    c0 = choices[0]
                    delta = c0.get("delta") or {}
                    if "content" in delta and delta["content"]:
                        content_parts.append(str(delta["content"]))
                    elif "message" in c0 and isinstance(c0["message"], dict):
                        m_content = c0["message"].get("content")
                        if m_content:
                            content_parts.append(str(m_content))
                    elif "text" in c0 and c0["text"]:
                        content_parts.append(str(c0["text"]))
            except Exception:
                continue
        if content_parts:
            res_sse = "".join(content_parts).strip()
            # Strip reasoning / think tags so the user NEVER sees the model's internal reasoning
            res_sse = re.sub(r'<think>[\s\S]*?</think>', '', res_sse, flags=re.IGNORECASE).strip()
            if res_sse:
                return res_sse

    # 2. Parse standard JSON response
    data: Any = None
    try:
        # Prefer the response parser, but retain a direct JSON decode fallback.
        # A few proxy/adapter combinations expose valid JSON in ``text`` while
        # their response.json() implementation fails.
        try:
            data = response.json()
        except (json.JSONDecodeError, ValueError):
            data = json.loads(text)
        if isinstance(data, dict):
            if "choices" in data and len(data["choices"]) > 0:
                c0 = data["choices"][0]
                if "message" in c0 and isinstance(c0["message"], dict):
                    msg = c0["message"]
                    content = _visible_content_to_text(msg.get("content"))
                    if content:
                        clean_c = re.sub(r'<think>[\s\S]*?</think>', '', content, flags=re.IGNORECASE).strip()
                        if clean_c:
                            return clean_c
                    # Fallback to reasoning / reasoning_content if content is empty (reasoning models)
                    reasoning_val = msg.get("reasoning") or msg.get("reasoning_content") or msg.get("thought")
                    fallback_c = _extract_reasoning_fallback(reasoning_val)
                    if fallback_c:
                        return fallback_c

                if "delta" in c0 and isinstance(c0["delta"], dict):
                    delta = c0["delta"]
                    content = _visible_content_to_text(delta.get("content"))
                    if content:
                        clean_c = re.sub(r'<think>[\s\S]*?</think>', '', content, flags=re.IGNORECASE).strip()
                        if clean_c:
                            return clean_c
                    reasoning_val = delta.get("reasoning") or delta.get("reasoning_content")
                    fallback_c = _extract_reasoning_fallback(reasoning_val)
                    if fallback_c:
                        return fallback_c
                if "text" in c0 and c0["text"] is not None and str(c0["text"]).strip():
                    clean_c = re.sub(r'<think>[\s\S]*?</think>', '', str(c0["text"]), flags=re.IGNORECASE).strip()
                    if clean_c:
                        return clean_c
            if "error" in data:
                err = data["error"]
                msg = err.get("message") if isinstance(err, dict) else str(err)
                raise ValueError(f"LLM API Error: {msg}")
            if "choices" in data:
                choice = (data.get("choices") or [{}])[0] or {}
                finish_reason = choice.get("finish_reason") or "unknown"
                model = data.get("model") or "configured model"
                raise ValueError(
                    f"LLM returned no visible answer (model={model}, finish_reason={finish_reason}). "
                    "The response was not used as a review result."
                )
    except (json.JSONDecodeError, ValueError) as err:
        if "LLM API Error" in str(err) or "LLM returned no visible answer" in str(err):
            raise

    # 3. Plain text fallback if not JSON or HTML
    if not text.startswith("{") and not text.startswith("<"):
        clean_t = re.sub(r'<think>[\s\S]*?</think>', '', text, flags=re.IGNORECASE).strip()
        if clean_t:
            return clean_t

    preview = text[:300].replace("\n", " ")
    raise ValueError(f"Invalid or empty LLM response format: {preview}")


def call_llm(prompt: str, system_prompt: str = "", timeout: int = 120, max_tokens: Optional[int] = None) -> str:
    """
    Calls any OpenAI-compatible endpoint (Custom API, OpenAI, OpenRouter, Groq, Ollama)
    using the official OpenAI client SDK format:
        client = OpenAI(base_url=..., api_key=...)
        reply = client.chat.completions.create(...)
        reply.choices[0].message.content
    Strictly returns the actual message content with reasoning (<think>...</think>) completely stripped.
    """
    if os.getenv("TESTING") == "1" or os.getenv("MOCK_LLM") == "1":
        return '{"is_defect": false, "confidence": 0.95, "plain_english_explanation": "Test mode clean.", "business_consequence": "None.", "repair_prompt": "None."}'

    config = get_llm_config()
    api_key = (
        config.get("api_key")
        or os.getenv("VULTR_INFERENCE_API_KEY")
        or os.getenv("VULTR_API_KEY")
        or os.getenv("LLM_API_KEY")
        or os.getenv("OPENAI_API_KEY")
        or ""
    ).strip()
    if not api_key:
        raise ValueError("No AI API key configured. Remote inference call refused for security.")

    clean_key = re.sub(r'^(?:Bearer\s+|["\'])', '', api_key, flags=re.IGNORECASE)
    clean_key = re.sub(r'["\']$', '', clean_key).strip()

    base_url = config.get("base_url", "") or os.getenv("CUSTOM_API_BASE_URL") or os.getenv("LLM_BASE_URL") or DEFAULT_LLM_BASE_URL
    norm_base = normalize_llm_base_url(base_url)
    model = config.get("model", "") or DEFAULT_LLM_MODEL

    call_timeout = float(timeout)
    if os.getenv("TESTING") != "1" and call_timeout < 45:
        call_timeout = 60.0

    model_name = (model or "").lower()
    is_reasoning_model = any(k in model_name for k in ["deepseek", "r1", "reasoning"])

    messages = []
    if system_prompt:
        if is_reasoning_model:
            # DeepSeek-R1 and reasoning models perform best with instructions at top of user prompt
            combined_prompt = f"{system_prompt.strip()}\n\n---\n\n{prompt.strip()}"
            messages.append({"role": "user", "content": combined_prompt})
        else:
            messages.append({"role": "system", "content": system_prompt})
            messages.append({"role": "user", "content": prompt})
    else:
        messages.append({"role": "user", "content": prompt})

    # 1. Primary path: Official OpenAI SDK format
    try:
        from openai import OpenAI
        import httpx

        http_proxy = (config.get("http_proxy") or os.getenv("HTTP_PROXY") or os.getenv("HTTPS_PROXY") or "").strip()
        is_local_target = any(host in norm_base.lower() for host in ["host.docker.internal", "localhost", "127.0.0.1", "::1"])

        client_kwargs = {
            "base_url": norm_base,
            "api_key": clean_key,
            "timeout": call_timeout
        }

        if http_proxy and not is_local_target:
            resolved_proxy = resolve_docker_target_url(http_proxy)
            try:
                client_kwargs["http_client"] = httpx.Client(proxy=resolved_proxy, timeout=call_timeout)
            except Exception as pe:
                logger.warning(f"Could not initialize httpx proxy: {pe}")

        client = OpenAI(**client_kwargs)
        create_kwargs = {
            "model": model,
            "messages": messages,
        }
        # Reviews and repair instructions require a visible final answer, not
        # a chain-of-thought. Some endpoints expose reasoning separately; disabling it
        # prevents a modest completion budget from being consumed before the
        # report/code reaches message.content.
        create_kwargs["temperature"] = 0.0
        if is_reasoning_model:
            create_kwargs["extra_body"] = {
                "reasoning": {"enabled": False},
            }
        if max_tokens:
            # Some endpoints treat max_tokens as deprecated.  The completion budget
            # includes reasoning tokens, so use the current field explicitly.
            create_kwargs["max_completion_tokens"] = max_tokens

        reply = client.chat.completions.create(**create_kwargs)
        if reply.choices and len(reply.choices) > 0:
            choice = reply.choices[0]
            msg = choice.message
            raw_content = _visible_content_to_text(getattr(msg, "content", None))
            # Strip reasoning / think tags so the user NEVER sees reasoning tokens
            clean_content = re.sub(r'<think>[\s\S]*?</think>', '', raw_content, flags=re.IGNORECASE).strip()
            if clean_content:
                return clean_content

            # Fallback for reasoning models (e.g. DeepSeek-R1 / V4.1 on Custom API)
            # when content is returned empty and response is emitted in reasoning
            extra = getattr(msg, "model_extra", {}) or {}
            reasoning_val = (
                getattr(msg, "reasoning", None)
                or getattr(msg, "reasoning_content", None)
                or extra.get("reasoning")
                or extra.get("reasoning_content")
            )
            fallback_res = _extract_reasoning_fallback(reasoning_val)
            if fallback_res:
                return fallback_res

    except Exception as sdk_err:
        logger.warning(f"OpenAI SDK call failed: {sdk_err}. Trying direct HTTP execution...")
        if "No AI API key" in str(sdk_err):
            raise

    # 2. Fallback path: Direct HTTP execution with robust error mapping
    headers = {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {clean_key}",
        "api-key": clean_key,
        "x-api-key": clean_key,
        "X-API-KEY": clean_key
    }
    payload = {
        "model": model,
        "messages": messages,
        "stream": False
    }
    payload["temperature"] = 0.0
    if is_reasoning_model:
        payload["reasoning"] = {"enabled": False}
    if max_tokens:
        payload["max_completion_tokens"] = max_tokens

    url = _clean_slashes(f"{norm_base}/chat/completions")

    try:
        response = execute_llm_http("post", url, headers=headers, json=payload, timeout=int(call_timeout))
        response.raise_for_status()
        return _extract_content_from_response(response)
    except requests.exceptions.HTTPError as e:
        if e.response is not None and e.response.status_code == 404:
            alt_url = _clean_slashes(url.replace("/v1/chat/completions", "/chat/completions"))
            if alt_url != url:
                try:
                    alt_resp = execute_llm_http("post", alt_url, headers=headers, json=payload, timeout=int(call_timeout))
                    if alt_resp.ok:
                        return _extract_content_from_response(alt_resp)
                except Exception:
                    pass
        raise


# ==================== CUSTOM API INFERENCE INTEGRATION ====================
CUSTOM_API_BASE_URL = os.getenv("CUSTOM_API_BASE_URL") or os.getenv("LLM_BASE_URL") or "https://api.openai.com/v1"

CUSTOM_DEFAULT_MODELS: List[Dict[str, Any]] = [
    {"id": "gpt-4o-mini", "name": "GPT-4o Mini", "type": "chat", "description": "High-speed reasoning and code analysis"},
    {"id": "gpt-4o", "name": "GPT-4o", "type": "chat", "description": "Advanced multi-modal general reasoning"},
    {"id": "claude-3-5-sonnet", "name": "Claude 3.5 Sonnet", "type": "chat", "description": "High precision coding and reasoning"},
    {"id": "deepseek-chat", "name": "DeepSeek Chat", "type": "chat", "description": "Dense coding and instruction following"},
    {"id": "deepseek-reasoner", "name": "DeepSeek Reasoner", "type": "chat", "description": "Next-gen deep reasoning"},
    {"id": "qwen-2.5-coder-32b", "name": "Qwen 2.5 Coder 32B", "type": "chat", "description": "Specialized open-weight code generation"},
    {"id": "text-embedding-3-small", "name": "Text Embedding 3 Small", "type": "embedding", "description": "Dense vector retrieval and indexing"}
]

# Backward-compatibility alias
VULTR_DEFAULT_MODELS = CUSTOM_DEFAULT_MODELS


def fetch_custom_api_models(api_key: Optional[str] = None) -> List[Dict[str, Any]]:
    """
    Fetches the live catalog of models available on the configured Custom API endpoint ({base_url}/models).
    Falls back gracefully to the curated default models catalog if offline or unreachable.
    """
    if os.getenv("TESTING") == "1":
        return list(CUSTOM_DEFAULT_MODELS)

    cfg = get_llm_config()
    base_url = normalize_llm_base_url(cfg.get("base_url") or CUSTOM_API_BASE_URL)
    target_url = f"{base_url}/models"
    key_to_use = api_key or cfg.get("api_key")
    headers = {"Accept": "application/json"}
    if key_to_use:
        clean_key = re.sub(r'^(?:Bearer\s+|["\'])', '', key_to_use.strip(), flags=re.IGNORECASE)
        headers["Authorization"] = f"Bearer {clean_key}"

    try:
        session = requests.Session()
        session.trust_env = False
        resp = session.get(target_url, headers=headers, timeout=5.0)
        if resp.ok:
            payload = resp.json()
            raw_models = payload.get("data", [])
            results = []
            for m in raw_models:
                m_id = m.get("id")
                if not m_id:
                    continue
                is_aux = any(x in m_id.lower() for x in ["embed", "rerank", "speech", "asr", "tts", "image", "audio", "music", "step"])
                results.append({
                    "id": m_id,
                    "name": m.get("name") or m_id,
                    "description": m.get("description", ""),
                    "type": "auxiliary" if is_aux else "chat"
                })
            if results:
                return results
    except Exception as exc:
        logger.debug("Failed to fetch live Custom API models: %s", exc)

    return list(CUSTOM_DEFAULT_MODELS)


# Backward-compatibility alias
fetch_vultr_inference_models = fetch_custom_api_models
