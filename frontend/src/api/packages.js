import api from "./client";

export const getPackages = () => api.get("/packages").then((r) => r.data);

export const getPackageCurrencies = () => api.get("/packages/currencies").then((r) => r.data);
