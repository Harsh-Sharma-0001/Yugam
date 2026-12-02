import llm from "../config/llm.js";
import summaryPrompt from "../prompts/summaryPrompt.js";
import { withTimeout } from "../../../shared/utils/asyncTimeout.js";

const INTERVIEW_LLM_TIMEOUT_MS = 20_000;
const capText = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : String(v || "").trim().slice(0, max));
const capList = (arr, limit = 8, itemMax = 300) =>
    Array.isArray(arr) ? arr.map((x) => capText(x, itemMax)).filter(Boolean).slice(0, limit) : [];

export function sanitizeInterviewSummaryOutput(parsed, computedAverageScore = 0) {
    const safeAvg = Math.min(100, Math.max(0, Math.round(Number(computedAverageScore) || 0)));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ...DEFAULT_FAILED_SUMMARY, overallScore: safeAvg };
    }

    let finalOverallScore = safeAvg;
    const parsedScore = Number(parsed.overallScore);
    if (safeAvg === 0) {
        finalOverallScore = 0;
    } else if (Number.isFinite(parsedScore)) {
        const minAllowed = Math.max(0, safeAvg - 3);
        const maxAllowed = Math.min(100, safeAvg + 3);
        finalOverallScore = Math.min(maxAllowed, Math.max(minAllowed, Math.round(parsedScore)));
    }

    if (safeAvg < 20) {
        const weaknesses = capList(parsed.weaknesses, 8, 300);
        const recommendations = capList(parsed.recommendations, 8, 300);
        return {
            overallScore: finalOverallScore,
            summary: capText(parsed.summary, 4000) || DEFAULT_FAILED_SUMMARY.summary,
            strengths: ["No demonstrable strengths observed due to unanswered or invalid responses."],
            weaknesses: weaknesses.length > 0 ? weaknesses : DEFAULT_FAILED_SUMMARY.weaknesses,
            recommendations: recommendations.length > 0 ? recommendations : DEFAULT_FAILED_SUMMARY.recommendations,
        };
    }

    const strengths = capList(parsed.strengths, 8, 300);
    return {
        overallScore: finalOverallScore,
        summary: capText(parsed.summary, 4000) || "Candidate completed the interview evaluation.",
        strengths: strengths.length > 0 ? strengths : ["Demonstrated foundational domain awareness."],
        weaknesses: capList(parsed.weaknesses, 8, 300),
        recommendations: capList(parsed.recommendations, 8, 300),
    };
}

const DEFAULT_FAILED_SUMMARY = {
    overallScore: 0,
    summary:
        "The candidate was unable to provide coherent or valid technical responses during this interview session. Responses were either empty, random characters, or entirely non-responsive. Significant preparation and structured practice are required before entering technical interviews.",
    strengths: [
        "No demonstrable strengths observed due to unanswered or invalid responses."
    ],
    weaknesses: [
        "Submitted invalid, random, or non-responsive answers to interview questions.",
        "Lacked technical depth and basic conceptual problem-solving.",
        "Did not attempt core domain or behavioral prompts."
    ],
    recommendations: [
        "Review core foundational concepts in the target technology stack.",
        "Practice explaining technical solutions step-by-step with working code.",
        "Use the STAR method (Situation, Task, Action, Result) for behavioral questions.",
        "Build hands-on projects to develop practical implementation experience.",
        "Conduct practice mock interviews to build technical communication confidence."
    ]
};

export const summaryAgent = async (data) => {
    const computedAverageScore = typeof data.computedAverageScore === "number"
        ? Math.max(0, Math.min(100, Math.round(data.computedAverageScore)))
        : 0;

    const validAnsweredCount = typeof data.validAnsweredCount === "number"
        ? data.validAnsweredCount
        : 0;

    // Fast-path: If all answers were gibberish / empty, return honest zero report immediately
    if (computedAverageScore === 0 || validAnsweredCount === 0) {
        return {
            ...DEFAULT_FAILED_SUMMARY,
            overallScore: 0,
        };
    }

    let response;
    try {
        const prompt = summaryPrompt({
            ...data,
            computedAverageScore,
            validAnsweredCount,
        });

        response = await withTimeout(
            () => llm.invoke(prompt),
            INTERVIEW_LLM_TIMEOUT_MS,
            "Interview summary LLM",
            504
        );

        const cleaned = response?.content
            ?.replace(/```json/g, "")
            ?.replace(/```/g, "")
            ?.trim() || "";

        const parsed = JSON.parse(cleaned);
        return sanitizeInterviewSummaryOutput(parsed, computedAverageScore);
    } catch (error) {
        console.error("Summary Agent Error:", error?.message);
        if (response?.content) {
            console.error("Summary Agent raw response content:", response.content);
        }

        // Resilient deterministic fallback
        return {
            overallScore: computedAverageScore,
            summary: computedAverageScore >= 50
                ? "Candidate demonstrated competent performance across technical interview questions."
                : DEFAULT_FAILED_SUMMARY.summary,
            strengths: computedAverageScore >= 50
                ? ["Demonstrated technical understanding of core interview topics."]
                : DEFAULT_FAILED_SUMMARY.strengths,
            weaknesses: DEFAULT_FAILED_SUMMARY.weaknesses,
            recommendations: DEFAULT_FAILED_SUMMARY.recommendations,
        };
    }
};
