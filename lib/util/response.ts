import { NextResponse } from "next/server";

export type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
  };
};

/**
 * standard error response envelope to prevent stack trace leaks
 */
export function errorResponse(message: string, status = 400, code = "BAD_REQUEST") {
  return NextResponse.json(
    { error: { code, message } } as ErrorEnvelope,
    { 
      status, 
      headers: { "Cache-Control": "no-store" } 
    }
  );
}

/**
 * standard json response wrapper
 */
export function jsonResponse(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return NextResponse.json(data, {
    status,
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
  });
}
