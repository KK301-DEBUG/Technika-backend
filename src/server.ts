// Load environment variables from .env
import "dotenv/config";
import "./sentry";
import app from "./app";
import { initializeSupabase } from "./lib/supabase";

const start = async () => {
  try {
    initializeSupabase();
    const port = process.env.PORT ? Number(process.env.PORT) : 3000;
    await app.listen({ port, host: "0.0.0.0" });
    console.log(`Server listening on ${port}`);
  } catch (err) {
    console.error("Failed to start server:", err);
    process.exit(1);
  }
};

start();
