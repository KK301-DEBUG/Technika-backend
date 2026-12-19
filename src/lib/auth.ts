import { FastifyRequest } from "fastify";
import { supabase } from "./supabase";

export interface AuthUser {
  id: string;
  email?: string;
  emailConfirmed?: boolean;
  phone?: string;
  role?: string;
  user_metadata?: Record<string, any>;
}

export async function validateAuthToken(request: FastifyRequest): Promise<AuthUser | null> {
  const auth = request.headers["authorization"];

  if (!auth || !auth.startsWith("Bearer ")) return null;

  const token = auth.slice(7);

  try {
    const { data, error } = await supabase.auth.getUser(token);

    if (error || !data.user) return null;

    return {
      id: data.user.id,
      email: data.user.email,
      emailConfirmed: Boolean(data.user.email_confirmed_at),
      phone: data.user.phone,
      role: data.user.role,
      user_metadata: data.user.user_metadata,
    };
  } catch {
    return null;
  }
}
