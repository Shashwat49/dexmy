import api from "./client";

export const mergePackageCart = (items) => api.put("/cart/merge", { items }).then((response) => response.data);
export const getPackageCart = () => api.get("/cart").then((response) => response.data);
export const clearPackageCart = () => api.delete("/cart").then((response) => response.data);
export const replacePackageCart = (items) => api.put("/cart", { items }).then((response) => response.data);
