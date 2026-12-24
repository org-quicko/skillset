import { loginRefusalMessage, type PublicIdentityProvider } from "@in-org-quicko/skillset-shared";
import { EyeIcon, EyeOffIcon } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { WordmarkButton } from "@/components/logo";
import { PROVIDER_ICONS } from "@/components/provider-icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useLogin } from "@/hooks/use-auth";
import { useLoginProviders } from "@/hooks/use-identity-providers";
import { ApiError } from "@/lib/api";
import { authClient } from "@/lib/auth-client";
import { loginPath, returnPath } from "@/lib/return-path";
import { useRouter } from "@/lib/use-router";

/**
 * Starts an external login. Better Auth answers with the provider's
 * authorization URL and the browser leaves the app for it — a top-level
 * navigation, not a client-side route change, because the provider is a
 * different origin.
 *
 * @param kind - The provider to sign in with.
 * @param search - The login page's query string, which names the page to return to.
 *
 * @remarks
 * Both callbacks are the login page carrying that page, so a successful login
 * is sent on from there and a refused one can be retried without losing it.
 * `errorCallbackURL` is what lands a refused or cancelled attempt back on
 * `LOGIN_PATH` with `?error=<code>` instead of Better Auth's own bare error
 * page — without it, `errorURL` in the OAuth state falls back to
 * `{baseURL}/error`, a route this app never renders.
 *
 * @example
 * ```ts
 * startExternalLogin("google", new URLSearchParams("next=%2Fsettings"));
 * ```
 */
function startExternalLogin(kind: string, search: URLSearchParams): void {
  const callbackURL = loginPath(returnPath(search, window.location.origin));
  void authClient.signIn.social({ provider: kind, callbackURL, errorCallbackURL: callbackURL });
}

function FieldLabel({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-xs text-foreground">{children}</span>
  );
}

export function LoginForm() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [reveal, setReveal] = useState(false);
  const login = useLogin();
  const providers = useLoginProviders();
  const { pathname, search, replace } = useRouter();

  // Set by the API when it bounces a failed or cancelled external login back
  // here. The code names which check refused it, so the message can be the
  // one that helps — an unapproved OAuth app and a wrong organisation look
  // identical to the person hitting them but are fixed in completely
  // different places. `replace`, not `navigate` — this is cleanup of a
  // one-time signal, not a step the back button should revisit.
  useEffect(() => {
    const error = search.get("error");
    if (error) {
      toast.error(loginRefusalMessage(error));
      const rest = new URLSearchParams(search);
      rest.delete("error");
      rest.delete("error_description");
      replace(rest.size > 0 ? `${pathname}?${rest}` : pathname);
    }
  }, [search, pathname, replace]);

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    login.mutate({ email, password });
  }

  const items = providers.data?.items ?? [];

  return (
    <div className="flex min-h-svh flex-col bg-background">
      <header className="border-b">
        <div className="mx-auto flex h-[54px] w-full max-w-[1200px] items-center px-7">
          <WordmarkButton />
        </div>
      </header>

      <div className="flex flex-1 items-start justify-center px-7 py-20 sm:py-24">
        <div className="flex w-full max-w-[400px] flex-col gap-6">
          <h1 className="text-[22px] font-medium tracking-tight">Sign in</h1>

          <form className="flex flex-col gap-3.5" onSubmit={handleSubmit}>
            <div className="flex flex-col gap-1.5">
              <FieldLabel>Email</FieldLabel>
              <Input
                type="email"
                autoComplete="email"
                placeholder="Eg. jane.doe@example.com"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                required
                className="h-11"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <FieldLabel>Password</FieldLabel>
              <div className="relative">
                <Input
                  type={reveal ? "text" : "password"}
                  autoComplete="current-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  required
                  className="h-11 pr-10"
                />
                <button
                  type="button"
                  aria-label={reveal ? "Hide password" : "Show password"}
                  onClick={() => setReveal((value) => !value)}
                  className="absolute top-1/2 right-1 flex -translate-y-1/2 cursor-pointer rounded-md p-2 text-muted-foreground transition-[color,scale] duration-150 ease-out outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 active:scale-[0.96]"
                >
                  {reveal ? <EyeIcon strokeWidth={1.75} className="size-[18px]" /> : <EyeOffIcon strokeWidth={1.75} className="size-[18px]" />}
                </button>
              </div>
            </div>

            {login.isError && (
              <p className="text-sm text-destructive">
                {login.error instanceof ApiError ? login.error.message : "Something went wrong."}
              </p>
            )}

            <Button type="submit" size="lg" className="mt-1 h-11 w-full" disabled={login.isPending}>
              {login.isPending ? "Signing in…" : "Sign in"}
            </Button>
          </form>

          {/* Below the password form, which is always present: it is the way
              back in when a provider is misconfigured or its client secret
              has expired (ADR-0015). */}
          {items.length > 0 && (
            <>
              <div className="flex items-center gap-3.5">
                <span className="h-px flex-1 bg-border" />
                <span className="text-xs text-muted-foreground">or</span>
                <span className="h-px flex-1 bg-border" />
              </div>
              <div className="flex flex-col gap-2.5">
                {items.map((provider) => (
                  <ProviderButton key={provider.kind} provider={provider} search={search} />
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function ProviderButton({ provider, search }: { provider: PublicIdentityProvider; search: URLSearchParams }) {
  const Icon = PROVIDER_ICONS[provider.kind];

  return (
    <Button
      type="button"
      variant="outline"
      size="lg"
      className="h-11 w-full"
      onClick={() => startExternalLogin(provider.kind, search)}
    >
      <Icon className="size-4" />
      Continue with {provider.display_name}
    </Button>
  );
}
