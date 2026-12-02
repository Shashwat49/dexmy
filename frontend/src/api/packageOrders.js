import api from "./client";

export const createPackageOrder = (payload) => api.post("/payments/packages/orders/checkout", payload).then((r) => r.data);
export const verifyPackageOrderRazorpay = (orderId, payload) => api.post(`/payments/packages/orders/${orderId}/razorpay/verify`, payload).then((r) => r.data);
export const getPackageOrderStatus = (orderId) => api.get(`/payments/packages/orders/${orderId}/status`).then((r) => r.data);
export const getPackageOrderInvoice = (orderId) => api.get(`/payments/packages/orders/${orderId}/invoice.pdf`, { responseType: "blob" }).then((r) => r.data);
