from routes import admin_refund


def test_admin_refund_returns_status():
    res = admin_refund("ord_101")
    assert res["status"] == "refunded"
    assert res["order_id"] == "ord_101"
