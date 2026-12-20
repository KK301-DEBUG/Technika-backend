import { FastifyRequest } from "fastify";
import { supabase } from "./supabase";
import { isBitEmail } from "./utils";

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

/** BIT Patna student: verified roll-number email / whitelist, or `profiles.is_bit`. */
export async function isBitUser(user: AuthUser): Promise<boolean> {
  if (user.emailConfirmed === true && isBitEmail(user.email)) return true;
  const { data } = await supabase.from("profiles").select("is_bit").eq("id", user.id).maybeSingle();
  return data?.is_bit === true;
}
