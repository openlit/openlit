import { withAuth } from "next-auth/middleware";
import { getToken } from "next-auth/jwt";
import {
	NextFetchEvent,
	NextMiddleware,
	NextRequest,
	NextResponse,
} from "next/server";
import {
	DEFAULT_LOGGED_IN_ROUTE,
	ALLOWED_OPENLIT_ROUTES_WITHOUT_TOKEN,
	ALLOWED_OPENLIT_ROUTE_PREFIXES_WITHOUT_TOKEN,
	ALLOWED_OPENLIT_ROUTES_WITH_TOKEN,
	ALLOWED_OPENLIT_ROUTE_PREFIXES_WITH_TOKEN,
	CRON_JOB_ROUTES,
	ENGINE_INTERNAL_ROUTES,
	ONBOARDING_WHITELIST_ROUTES,
	ONBOARDING_WHITELIST_ROUTE_PREFIXES,
	ONBOARDING_WHITELIST_API_ROUTES,
	INSTANCE_ADMIN_ROUTE_PREFIX,
	INSTANCE_ADMIN_API_ROUTE_PREFIX,
} from "@/constants/route";
import { isValidCronJobRequest } from "@/helpers/server/cron-auth";
import { isApiKeyPathAllowed } from "@/lib/platform/api-key-access/scopes";
import getMessage from "@/constants/messages";

const CLIENT_TENANT_HEADERS = [
	"x-database-config-id",
	"x-openlit-database-config-id",
] as const;

function stripClientTenantHeaders(headers: Headers) {
	for (const name of CLIENT_TENANT_HEADERS) {
		headers.delete(name);
	}
}

const rateLimitWindows = new Map<string, { count: number; resetAt: number }>();
// UI pages (telemetry/agents/dashboards) fire multiple parallel reads per
// navigation. 120/min was too low and 429'd normal tab switching; 10x keeps
// a abuse ceiling without breaking self-hosted browsing + auto-refresh.
const SENSITIVE_API_RATE_LIMIT = 1200;
const SENSITIVE_API_RATE_LIMIT_WINDOW_MS = 60_000;
const SENSITIVE_API_RATE_LIMIT_CLEANUP_MS = 60_000;
const RATE_LIMITED_API_PREFIXES = [
	"/api/organisation",
	"/api/metrics",
	"/api/telemetry",
	"/api/observability",
	"/api/prompt",
	"/api/evaluation",
	"/api/agents",
	"/api/alerts",
	"/api/vault",
	"/api/admin",
	"/api/context",
	"/api/manage-dashboard",
];
let nextRateLimitCleanupAt = 0;

function isWithinPrefix(pathname: string, prefix: string) {
	return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function shouldRateLimitApi(pathname: string) {
	return RATE_LIMITED_API_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function getClientRateLimitKey(request: NextRequest) {
	// `X-Forwarded-For` / `X-Real-IP` are client-settable, so an attacker on a
	// deployment not fronted by a proxy that rewrites them could send a fresh
	// value per request and never hit the rate-limit ceiling. Only trust these
	// headers when the operator opts in (deployment is behind a trusted proxy).
	if (process.env.TRUST_PROXY_HEADERS === "true") {
		const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
		if (forwarded) return forwarded;
		const realIp = request.headers.get("x-real-ip");
		if (realIp) return realIp;
	}
	// Otherwise key on the real connection IP when the runtime exposes it,
	// falling back to a single shared bucket (same as before when no proxy
	// header was present) rather than a spoofable one.
	return request.ip || "unknown";
}

function isRateLimited(request: NextRequest) {
	const now = Date.now();
	if (now >= nextRateLimitCleanupAt) {
		rateLimitWindows.forEach((window, key) => {
			if (window.resetAt <= now) rateLimitWindows.delete(key);
		});
		nextRateLimitCleanupAt = now + SENSITIVE_API_RATE_LIMIT_CLEANUP_MS;
	}

	const key = getClientRateLimitKey(request);
	const window = rateLimitWindows.get(key);

	if (!window || window.resetAt <= now) {
		rateLimitWindows.set(key, {
			count: 1,
			resetAt: now + SENSITIVE_API_RATE_LIMIT_WINDOW_MS,
		});
		return false;
	}

	window.count += 1;
	return window.count > SENSITIVE_API_RATE_LIMIT;
}



export default function checkAuth(next: NextMiddleware) {
	return withAuth(
		async function middleware(request: NextRequest, _next: NextFetchEvent) {
			const pathname = request.nextUrl.pathname;
			if (
				pathname.startsWith("/_next") ||
				pathname.startsWith("/static") ||
				pathname.startsWith("/images") ||
				pathname === "/api/auth/verify-key"
			) {
				// Static assets: skip all auth logic and let the request
				// continue to the underlying resource. We must return a
				// pass-through response directly here — this middleware is the
				// chain terminus, so its `next` is `NextResponse.next` itself,
				// and calling it as `next(request, event)` uses the request as
				// the response init and throws ("middleware accepts an async
				// API directly"), which surfaces as a 500 on every /images/*
				// (and /static) request.
				return NextResponse.next();
			}

			const requestHeaders = new Headers(request.headers);
			stripClientTenantHeaders(requestHeaders);
			const continueWithoutClientTenant = () =>
				NextResponse.next({
					request: { headers: requestHeaders },
				});

			const isWithTokenRoute =
				ALLOWED_OPENLIT_ROUTES_WITH_TOKEN.includes(pathname) ||
				ALLOWED_OPENLIT_ROUTE_PREFIXES_WITH_TOKEN.some((prefix) =>
					pathname.startsWith(prefix)
				);

			const authHeader = request.headers.get("Authorization") || "";
			if (authHeader.startsWith("Bearer ")) {
				if (!isWithTokenRoute) {
					return NextResponse.json({ error: "Forbidden" }, { status: 403 });
				}

				const apiKey = authHeader.replace(/^Bearer /, "").trim();
				if (!apiKey) {
					return NextResponse.json({ error: "Invalid API key" }, { status: 401 });
				}

				try {
					const verifyUrl = new URL("/api/auth/verify-key", request.url);
					const res = await fetch(verifyUrl, {
						headers: {
							Authorization: authHeader,
						},
					});

					if (res.ok) {
						const data = await res.json();
						if (data.valid && data.databaseConfigId) {
							if (!isApiKeyPathAllowed(pathname, data.scopes)) {
								return NextResponse.json(
									{ error: getMessage().API_KEY_FEATURE_ACCESS_DENIED },
									{ status: 403 }
								);
							}
							requestHeaders.set("x-database-config-id", data.databaseConfigId);
							if (data.organisationId) {
								requestHeaders.set(
									"x-openlit-organisation-id",
									String(data.organisationId)
								);
							} else {
								requestHeaders.delete("x-openlit-organisation-id");
							}
							if (data.projectId) {
								requestHeaders.set(
									"x-openlit-project-id",
									String(data.projectId)
								);
							} else {
								requestHeaders.delete("x-openlit-project-id");
							}
							if (data.environment) {
								requestHeaders.set(
									"x-openlit-environment",
									String(data.environment)
								);
							} else {
								requestHeaders.delete("x-openlit-environment");
							}
							requestHeaders.delete("x-openlit-database-config-id");
							// An API-key request acts as the key, never as whoever is
							// also logged in: route wrappers skip RBAC for verified keys,
							// so a session cookie must not ride along.
							requestHeaders.delete("cookie");
							// Forward the rewritten request headers. Passing a NextRequest
							// to NextResponse.next() would use it as the *response* init,
							// echoing every request header (Authorization, cookies) back
							// to the client and dropping the deletions above.
							return continueWithoutClientTenant();
						}
					}
				} catch (e) {
					console.error("Middleware API key validation error:", e);
				}

				return NextResponse.json({ error: "Invalid API key" }, { status: 401 });
			}

			try {
				const token = await getToken({ req: request });
				const isAuth = !!token;
				const isAllowedRequestWithoutToken =
					ALLOWED_OPENLIT_ROUTES_WITHOUT_TOKEN.includes(pathname) ||
					ALLOWED_OPENLIT_ROUTE_PREFIXES_WITHOUT_TOKEN.some((prefix) =>
						pathname.startsWith(prefix)
					);
				const isCronJobRoute = CRON_JOB_ROUTES.includes(pathname);
				const isEngineRoute = ENGINE_INTERNAL_ROUTES.includes(pathname);
				const isAuthPage =
					pathname.startsWith("/login") || pathname.startsWith("/register");
				const isApiPage = pathname.startsWith("/api");
				const isRateLimitedApi = shouldRateLimitApi(pathname);
				const isInstanceAdminPage = isWithinPrefix(pathname, INSTANCE_ADMIN_ROUTE_PREFIX);
				const isInstanceAdminApi = isWithinPrefix(pathname, INSTANCE_ADMIN_API_ROUTE_PREFIX);
				const method = request.method.toUpperCase();
				const isOnboardingWhitelistedPage = ONBOARDING_WHITELIST_ROUTES.includes(
					pathname
				) || ONBOARDING_WHITELIST_ROUTE_PREFIXES.some(
					(prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
				);
				const exactApiRoutes: readonly string[] =
					method in ONBOARDING_WHITELIST_API_ROUTES.exact
						? ONBOARDING_WHITELIST_API_ROUTES.exact[
								method as keyof typeof ONBOARDING_WHITELIST_API_ROUTES.exact
							]
						: [];
				const prefixApiRoutes: readonly string[] =
					method in ONBOARDING_WHITELIST_API_ROUTES.prefix
						? ONBOARDING_WHITELIST_API_ROUTES.prefix[
								method as keyof typeof ONBOARDING_WHITELIST_API_ROUTES.prefix
							]
						: [];
				const isOnboardingWhitelistedApi =
					isApiPage &&
					(exactApiRoutes.includes(pathname) ||
						prefixApiRoutes.some((route: string) =>
							pathname.startsWith(route)
						));
				const isOnboardingWhitelisted =
					isOnboardingWhitelistedPage || isOnboardingWhitelistedApi;
				if (isAuthPage) {
					if (isAuth) {
						// Check if user needs onboarding
						if (token.hasCompletedOnboarding === false) {
							return NextResponse.redirect(
								new URL("/onboarding", request.url)
							);
						}
						return NextResponse.redirect(
							new URL(DEFAULT_LOGGED_IN_ROUTE, request.url)
						);
					}

					return continueWithoutClientTenant();
				}

				if (isApiPage) {
					if (
						isRateLimitedApi &&
						!isCronJobRoute &&
						!isEngineRoute &&
						isRateLimited(request)
					) {
						return NextResponse.json(
							{ error: "Too many requests" },
							{ status: 429 }
						);
					}

					// Instance admin APIs need a session whose user is the instance
					// admin. Route handlers repeat the check against the database.
					if (isInstanceAdminApi) {
						if (!isAuth) {
							return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
						}
						if (token.isInstanceAdmin !== true) {
							return NextResponse.json(
								{ error: getMessage().INSTANCE_ADMIN_REQUIRED },
								{ status: 403 }
							);
						}
					}

					if (isEngineRoute) {
						// Edge middleware cannot use Node crypto; the route handler
						// does the constant-time secret check.
						if (request.headers.get("x-openlit-engine-secret")) {
							return continueWithoutClientTenant();
						}
						return NextResponse.json({ error: "Forbidden" }, { status: 403 });
					}

					if (isAuth || isAllowedRequestWithoutToken || isCronJobRoute) {
						if (isCronJobRoute) {
							if (isValidCronJobRequest(request)) {
								return continueWithoutClientTenant();
							}
							return NextResponse.json(
								{ error: "Forbidden" },
								{ status: 403 }
							);
						}
					// Enforce onboarding restrictions for authenticated API calls.
					// Only explicitly whitelisted API routes should work before onboarding.
					// Routes that are allowed without token should also bypass onboarding check.
					if (
						isAuth &&
						token.hasCompletedOnboarding === false &&
						!isOnboardingWhitelisted &&
						!isAllowedRequestWithoutToken
					) {
						return NextResponse.json(
							{ error: "Please complete onboarding first" },
							{ status: 403 }
						);
					}
						return continueWithoutClientTenant();
					}
				}

				if (!isAuth) {
					if (isApiPage) {
						return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
					}
					let from = pathname;
					if (request.nextUrl.search) {
						from += request.nextUrl.search;
					}

					return NextResponse.redirect(
						new URL(`/login?callbackUrl=${encodeURIComponent(from)}`, request.url)
					);
				}

				// Check if authenticated user needs onboarding
				if (
					isAuth &&
					token.hasCompletedOnboarding === false &&
					!isOnboardingWhitelisted
				) {
					return NextResponse.redirect(
						new URL("/onboarding", request.url)
					);
				}

				if (isInstanceAdminPage && token.isInstanceAdmin !== true) {
					return NextResponse.redirect(
						new URL(DEFAULT_LOGGED_IN_ROUTE, request.url)
					);
				}

				return continueWithoutClientTenant();
			} catch (error) {
				// If there's an error getting the token (e.g., invalid/corrupted token),
				// treat as unauthenticated and redirect to login
				console.error("Auth middleware error:", error);
				
				const isAuthPage =
					pathname.startsWith("/login") || pathname.startsWith("/register");
				
				if (!isAuthPage) {
					let from = pathname;
					if (request.nextUrl.search) {
						from += request.nextUrl.search;
					}

					return NextResponse.redirect(
						new URL(`/login?callbackUrl=${encodeURIComponent(from)}`, request.url)
					);
				}
				
				return continueWithoutClientTenant();
			}
		},
		{
			callbacks: {
				async authorized() {
					// This is a work-around for handling redirect on auth pages.
					// We return true here so that the middleware function above
					// is always called.
					return true;
				},
			},
		}
	);
}
