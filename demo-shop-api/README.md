# Demo Repository: `shop-api` (Verified Fix Loop 3-Minute Demo)

This repository is the ready-to-run demo target for **Preflight × Atlassian Verified Fix Loop**.

> The Bitbucket merge check is not active in this version, so the demo shows blockers in Code Insights, Jira and Rovo. It does not stop the merge in Bitbucket.

## 3-Minute Demo Walkthrough
1. **Push Initial PR ("Add admin refund endpoint"):**
   - `config.py` has a hardcoded Stripe key (`RED-01`).
   - `routes.py` has an unprotected `/admin/refund` route (`RED-02`).
   - Bitbucket Pipelines runs the Preflight pipe -> Code Insights shows **2 blockers**, and Jira creates **SHOP-31** and **SHOP-32** in `Detected`.
2. **Good Fix (`config.py`):**
   - Replace `STRIPE_API_KEY` with `os.environ["STRIPE_API_KEY"]`.
   - Pipeline reruns -> **SHOP-31** turns **`Verified`** and moves to Done. SHOP-32 stays open.
3. **Bad Fix (`routes.py` — The Wow Moment):**
   - Add an auth guard `Depends(require_admin)`, but introduce `cursor.execute(f"SELECT * FROM refunds WHERE id={order_id}")` (`RED-03`).
   - Pipeline reruns -> **SHOP-32** turns **`Failed: new blocker in the same file`** and refuses to close!
4. **Correct Fix (`routes.py`):**
   - Use parameterized SQL. Pipeline reruns -> **SHOP-32** turns **`Verified`**, and no blockers remain open.
5. **Ask Rovo:**
   - *"Can we ship 2.4?"* ➔ *"Yes. 2 blockers found, both verified fixed. Not checked: runtime behaviour."*
