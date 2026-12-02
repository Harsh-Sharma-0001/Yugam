import api from "../utils/axios";

export const generateRoadmapApi = async (payload, { idempotencyKey } = {}) => {
  try {
    const config = idempotencyKey
      ? { headers: { "Idempotency-Key": idempotencyKey } }
      : undefined;
    const response = await api.post("/api/roadmap/generate", payload, config);
    return response.data;
  } catch (error) {
    console.error("Generate Roadmap API Error:", error);
    throw error;
  }
};

export const getAllRoadmapsApi = async () => {
  const response = await api.get("/api/roadmap/all");
  return response.data;
};

export const getRoadmapByIdApi = async (id) => {
  const response = await api.get(`/api/roadmap/${id}`);
  return response.data;
};
