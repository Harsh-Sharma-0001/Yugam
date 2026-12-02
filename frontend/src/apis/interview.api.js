import api from "../utils/axios";

export const startInterview = async (data) => {
  try {
    const response = await api.post("/api/interview/start", data);
    return response.data;
  } catch (error) {
    console.error("Start interview error:", error);
    throw error;
  }
};

export const getInterview = async (id) => {
  try {
    const response = await api.get(`/api/interview/${id}`);
    return response.data;
  } catch (error) {
    console.error("Get interview error:", error);
    return error.response?.data || null;
  }
};

export const submitAnswer = async (data) => {
  try {
    const response = await api.post(`/api/interview/answer`, data);
    return response.data;
  } catch (error) {
    console.error("Submit answer error:", error);
    return error.response?.data || {
      success: false,
      message: error.response?.data?.message || error.message || "Failed to submit answer.",
    };
  }
};

export const getAllInterviews = async () => {
  try {
    const response = await api.get(`/api/interview/all`);
    return response.data;
  } catch (error) {
    console.error("Get all interviews error:", error);
    return error.response?.data || null;
  }
};

export const executeCode = async ({ language, source_code, stdin }) => {
  try {
    const response = await api.post("/api/interview/code/run", {
      language,
      source_code,
      stdin,
    });
    return response.data;
  } catch (error) {
    console.error("Execute code error:", error);
    const message =
      error.response?.data?.message ||
      (error.response?.status === 503
        ? "Code execution engine is currently unavailable."
        : "Failed to execute code.");
    return {
      success: false,
      message,
    };
  }
};

export const pollCodeStatus = async (token) => {
  try {
    const response = await api.get(`/api/interview/code/status/${token}`);
    return response.data;
  } catch (error) {
    console.error("Poll code status error:", error);
    const message =
      error.response?.data?.message || "Failed to retrieve execution status.";
    return {
      success: false,
      message,
    };
  }
};

export const getStudentsPerformanceDirectory = async (params = {}) => {
  try {
    const response = await api.get("/api/interview/students-directory", { params });
    return response.data;
  } catch (error) {
    console.error("getStudentsPerformanceDirectory error:", error);
    return error.response?.data || { success: false, message: error.message };
  }
};

export const exportStudentsDirectoryFile = async (format = "csv", params = {}) => {
  try {
    const response = await api.get("/api/interview/students-directory/export", {
      params: { ...params, format },
      responseType: "blob",
    });

    const blob = new Blob([response.data], {
      type:
        format === "xlsx"
          ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          : "text/csv;charset=utf-8;",
    });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.setAttribute("download", `Yugam_Student_Report.${format}`);
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.URL.revokeObjectURL(url);
    return { success: true };
  } catch (error) {
    console.error("exportStudentsDirectoryFile error:", error);
    return { success: false, message: "Export download failed." };
  }
};

export const scheduleInterview = async (data) => {
  try {
    const response = await api.post("/api/interview/schedule", data);
    return response.data;
  } catch (error) {
    console.error("scheduleInterview error:", error);
    throw error;
  }
};

export const getScheduledInterviews = async (params = {}) => {
  try {
    const response = await api.get("/api/interview/schedule", { params });
    return response.data;
  } catch (error) {
    console.error("getScheduledInterviews error:", error);
    return error.response?.data || { success: false, scheduledInterviews: [] };
  }
};

export const updateScheduleStatus = async (id, data) => {
  try {
    const response = await api.patch(`/api/interview/schedule/${id}/status`, data);
    return response.data;
  } catch (error) {
    console.error("updateScheduleStatus error:", error);
    throw error;
  }
};

export const deleteScheduledInterview = async (id) => {
  try {
    const response = await api.delete(`/api/interview/schedule/${id}`);
    return response.data;
  } catch (error) {
    console.error("deleteScheduledInterview error:", error);
    return error.response?.data || { success: false, message: error.message };
  }
};

export const joinLiveRoom = async (scheduleId) => {
  try {
    const response = await api.post(`/api/interview/live/join/${scheduleId}`);
    return response.data;
  } catch (error) {
    console.error("joinLiveRoom error:", error);
    return error.response?.data || { success: false, message: error.message };
  }
};

export const completeLiveRoom = async (liveId, data) => {
  try {
    const response = await api.post(`/api/interview/live/${liveId}/complete`, data);
    return response.data;
  } catch (error) {
    console.error("completeLiveRoom error:", error);
    return error.response?.data || { success: false, message: error.message };
  }
};

export const leaveLiveRoomApi = async (liveId) => {
  try {
    const response = await api.post(`/api/interview/live/${liveId}/leave`);
    return response.data;
  } catch (error) {
    console.error("leaveLiveRoomApi error:", error);
    return error.response?.data || { success: false, message: error.message };
  }
};

export const getLiveRoomReport = async (liveId) => {
  try {
    const response = await api.get(`/api/interview/live/${liveId}`);
    return response.data;
  } catch (error) {
    console.error("getLiveRoomReport error:", error);
    return error.response?.data || { success: false, message: error.message };
  }
};

export const getLiveRoomBySchedule = async (scheduleId) => {
  try {
    const response = await api.get(`/api/interview/live/schedule/${scheduleId}`);
    return response.data;
  } catch (error) {
    console.error("getLiveRoomBySchedule error:", error);
    return error.response?.data || { success: false, message: error.message };
  }
};

export const getLiveIceServersApi = async (liveId) => {
  try {
    const response = await api.get(`/api/interview/live/${liveId}/ice-servers`);
    return response.data;
  } catch (error) {
    console.warn("getLiveIceServersApi warning (falling back to default STUN):", error?.message);
    return { success: false, iceServers: null };
  }
};
