import api from "./client";

export const getAcademicPrograms = () => api.get("/academic-programs").then((response) => response.data);
export const getAdminAcademicPrograms = () => api.get("/admin/academic-programs").then((response) => response.data);
export const createAcademicProgram = (payload) => api.post("/admin/academic-programs", payload).then((response) => response.data);
export const updateAcademicProgram = (id, payload) => api.patch(`/admin/academic-programs/${id}`, payload).then((response) => response.data);
export const updateAcademicProgramSubjects = (id, subjectIds) => api.put(`/admin/academic-programs/${id}/subjects`, { subject_ids: subjectIds }).then((response) => response.data);
