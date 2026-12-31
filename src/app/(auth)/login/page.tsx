import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { AuthGuard } from "@/components/auth/auth-guard";
import { hasAdminAccount } from "@/lib/auth/setup";
import { getLoginChallengeUserId } from "@/lib/auth/login-challenge";
import { getUserFromSession, SESSION_COOKIE } from "@/lib/auth/session";
import { getEnv } from "@/lib/cloudflare";
import { shouldUseTailscaleAuth } from "@/lib/auth/tailscale";
import { authPageMetadata } from "../auth-metadata";
import { LoginClient } from "./login-client";

export const dynamic = "force-dynamic";

export const generateMetadata = () => authPageMetadata("auth.signIn");

function singleSearchParam(value: string | string[] | undefined): string | undefined {
	return typeof value === "string" ? value : undefined;
}

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ add?: string | string[]; tailscale?: string | string[]; tailscaleMfa?: string | string[] }> }) {
	const params = await searchParams;
	const adding = singleSearchParam(params.add) === "1";
	const tailscaleError = singleSearchParam(params.tailscale);
	const tailscaleMfa = singleSearchParam(params.tailscaleMfa);
	const env = getEnv();
	if (!(await hasAdminAccount(env))) redirect("/setup");
	const cookieStore = await cookies();
	const user = await getUserFromSession(env, cookieStore.get(SESSION_COOKIE)?.value);
	if (user && !user.disabled && !adding) redirect("/inbox");
	if (!adding && !tailscaleError && !tailscaleMfa && shouldUseTailscaleAuth(env, await headers())) redirect("/api/auth/tailscale");
	const initialErrorKey = tailscaleError === "unmatched"
		? "auth.tailscaleUnmatched" as const
		: tailscaleError === "missing"
			? "auth.tailscaleMissing" as const
			: undefined;
	const initialChallengeToken = tailscaleMfa && await getLoginChallengeUserId(env, tailscaleMfa)
		? tailscaleMfa
		: undefined;

	return (
		<AuthGuard mode="public" allowAuthenticated={adding}>
			<LoginClient adding={adding} initialErrorKey={initialErrorKey} initialChallengeToken={initialChallengeToken} />
		</AuthGuard>
	);
}
