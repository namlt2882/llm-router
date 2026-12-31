import { NextResponse } from "next/server";
import { listOidcProviderSummaries, wavebotOidcConfigured } from "@/lib/auth/oidcProviders";

/**
 * Public: which login doors this deployment has (fork patch #3, rewritten for
 * the WaveBot OIDC provider). The login page asks before rendering a password
 * form that would be refused.
 */
export async function GET() {
  try {
    return NextResponse.json(
      {
        wavebot: wavebotOidcConfigured(),
        providers: await listOidcProviderSummaries(),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return NextResponse.json(
      { wavebot: wavebotOidcConfigured(), providers: [] },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
}
