import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load local dev .env files only outside production and never override container/process env vars
if (process.env.NODE_ENV !== "production") {
  dotenv.config({ path: path.resolve(__dirname, "../../.env"), quiet: true });
  dotenv.config({ path: path.resolve(__dirname, ".env"), quiet: true });
}

export default process.env;
