import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { ACCOUNTS_COOKIE, cookieOptions, rememberLogin } from "@/lib/auth/accounts";
import { recordAuthActivity } from "@/lib/auth/activity";
import { createLoginChallenge } from "@/lib/auth/login-challenge";
import { createSession, getUserFromSession, SESSION_COOKIE } from "@/lib/auth/session";
import {
	findTailscaleUser,
	getTailscaleIdentity,
	hostnameFromHostHeader,
	isTailscaleAuthHost,
	tailscaleAuthEnabled,
} from "@/lib/auth/tailscale";

export const dynamic = "force-dynamic";

function readCookie(request: Request, name: string): string | undefined {
	for (const part of (request.headers.get("cookie") ?? "").split(";")) {
		const separator = part.indexOf("=");
		if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
		const value = part.slice(separator + 1).trim();
		try {
			return decodeURIComponent(value);
		} catch {
			return value;
		}
	}
	return undefined;
}

function tailscaleRedirect(request: Request, path: string): URL {
	const host = hostnameFromHostHeader(request.headers.get("host"));
	return new URL(path, `https://${host}`);
}

function redirectResponse(url: URL) {
	const response = NextResponse.redirect(url, 303);
	response.headers.set("Cache-Control", "no-store");
	return response;
}

function loginRedirect(request: Request, reason: "missing" | "unmatched") {
	const url = tailscaleRedirect(request, "/login");
	url.searchParams.set("tailscale", reason);
	return redirectResponse(url);
}

export async function GET(request: Request) {
	const env = getEnv();
	if (!tailscaleAuthEnabled(env) || !isTailscaleAuthHost(env, request.headers.get("host"))) {
		return NextResponse.json({ error: "Not found" }, { status: 404 });
	}

	const identity = getTailscaleIdentity(request.headers);
	if (!identity) return loginRedirect(request, "missing");

	const user = await findTailscaleUser(env, identity.login);
	if (!user || user.disabled || user.deletedAt) return loginRedirect(request, "unmatched");

	const activeUser = await getUserFromSession(env, readCookie(request, SESSION_COOKIE));
	const activeUserEnabled = activeUser && !activeUser.disabled && !activeUser.deletedAt ? activeUser : null;
	if (activeUserEnabled?.id === user.id) return redirectResponse(tailscaleRedirect(request, "/inbox"));

	if (user.totpEnabled && user.totpSecret) {
		const challengeToken = await createLoginChallenge(env, user.id);
		const url = tailscaleRedirect(request, "/login");
		url.searchParams.set("tailscaleMfa", challengeToken);
		if (activeUserEnabled) url.searchParams.set("add", "1");
		return redirectResponse(url);
	}

	const token = await createSession(env, user.id);
	await recordAuthActivity(env, { action: "auth.login", userId: user.id, request });
	const response = redirectResponse(tailscaleRedirect(request, "/inbox"));
	response.cookies.set(SESSION_COOKIE, token, cookieOptions());
	await rememberLogin(
		env,
		response,
		readCookie(request, ACCOUNTS_COOKIE),
		token,
		readCookie(request, SESSION_COOKIE),
	);
	return response;
}
