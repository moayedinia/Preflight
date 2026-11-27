# Intentionally contains a RED-02 blocker (unprotected admin route) for Step 1 of the demo.

class MockApp:
    def post(self, path: str):
        def decorator(fn):
            return fn
        return decorator


app = MockApp()


@app.post("/admin/refund")
def admin_refund(order_id: str):
    return {"status": "refunded", "order_id": order_id}
