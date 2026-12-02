import llm from "../config/llm.js";
import feedbackPrompt from "../prompts/feedbackPrompt.js";
import { isGibberishOrEmpty, getZeroScoreFeedback } from "../utils/answerValidator.js";
import { withTimeout } from "../../../shared/utils/asyncTimeout.js";

export const INTERVIEW_LLM_TIMEOUT_MS = 20_000;

const clampScore = (val) => {
    const num = Number(val);
    if (!Number.isFinite(num)) return 0;
    return Math.min(100, Math.max(0, Math.round(num)));
};

const capText = (val, maxLen) =>
    typeof val === "string" ? val.trim().slice(0, maxLen) : String(val || "").trim().slice(0, maxLen);

const capStringList = (arr, maxItems = 8, maxItemLen = 300) =>
    Array.isArray(arr)
        ? arr.map((item) => capText(item, maxItemLen)).filter(Boolean).slice(0, maxItems)
        : [];

export function sanitizeInterviewFeedbackOutput(parsed) {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return getZeroScoreFeedback();
    }

    const score = clampScore(parsed.score);
    const relevance = clampScore(parsed.relevance);

    if (score === 0 || relevance === 0) {
        const improvements = capStringList(parsed.improvements, 8, 300);
        return {
            score: 0,
            correctness: 0,
            clarity: 0,
            relevance: 0,
            detail: 0,
            efficiency: 0,
            communication: 0,
            problemSolving: 0,
            creativity: 0,
            feedback:
                capText(parsed.feedback, 4000) ||
                "The submitted response does not address the question asked.",
            improvements:
                improvements.length > 0
                    ? improvements
                    : [
                          "Directly address the core concepts of the prompt.",
                          "Provide concrete technical details or implementation steps.",
                      ],
        };
    }

    return {
        score,
        correctness: clampScore(parsed.correctness ?? score),
        clarity: clampScore(parsed.clarity ?? score),
        relevance,
        detail: clampScore(parsed.detail ?? score),
        efficiency: clampScore(parsed.efficiency ?? score),
        communication: clampScore(parsed.communication ?? score),
        problemSolving: clampScore(parsed.problemSolving ?? score),
        creativity: clampScore(parsed.creativity ?? score),
        feedback: capText(parsed.feedback, 4000) || "Answer evaluated against technical criteria.",
        improvements: capStringList(parsed.improvements, 8, 300),
    };
}

export const feedbackAgent = async (data) => {
    // 1. Deterministic Proctor Anti-Gibberish Check
    const candidateAnswer = data.answer || "";
    if (isGibberishOrEmpty(candidateAnswer)) {
        return getZeroScoreFeedback();
    }

    let response;
    try {
        const prompt = feedbackPrompt(data);

        response = await withTimeout(
            () => llm.invoke(prompt),
            INTERVIEW_LLM_TIMEOUT_MS,
            "Interview feedback LLM",
            504
        );

        const cleaned = response?.content
            ?.replace(/```json/g, "")
            ?.replace(/```/g, "")
            ?.trim() || "";

        const parsed = JSON.parse(cleaned);

        // 2. Strict Score Normalization, Bounds Caps & Zero-Score Enforcement
        return sanitizeInterviewFeedbackOutput(parsed);
    } catch (error) {
        console.error("Feedback Agent Error:", error?.message);
        if (response?.content) {
            console.error("Feedback Agent raw response content:", response.content);
        }

        throw new Error("Failed to generate feedback");
    }
};
