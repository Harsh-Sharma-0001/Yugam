import { ChatGroq } from "@langchain/groq";
import dotenv from "dotenv";

dotenv.config({ quiet: true });

const llm = new ChatGroq({
    apiKey: process.env.GROQ_API_KEY || "mock-groq-key-test",
    model: "openai/gpt-oss-20b",
    temperature: 0.2,
    maxTokens: 6000,
    maxRetries: 2,
});

export default llm;
