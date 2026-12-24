import { useEffect, type ReactNode } from "react";
import type { User } from "@in-org-quicko/skillset-shared";
import { BootstrapForm } from "@/components/bootstrap-form";
import { ChangePasswordRequired } from "@/components/change-password-required";
import { Header } from "@/components/header";
import { LoginForm } from "@/components/login-form";
import { SettingsPage } from "@/components/settings-page";
import { SkillsPanel } from "@/components/skills-panel";
import { Spinner } from "@/components/ui/spinner";
import { useCurrentUser, useSetupState } from "@/hooks/use-auth";
import { loginPath, returnPath } from "@/lib/return-path";
import { LOGIN_PATH } from "@/lib/routes";
import { useRouter } from "@/lib/use-router";

const SETTINGS_PATH = "/settings";
const SETTINGS_PATH_PREFIX = "/settings/";

/** True for `/settings` itself and any of its sub-paths — never a merely-prefixed path like `/settings-export`. */
function isSettingsPath(pathname: string): boolean {
  return pathname === SETTINGS_PATH || pathname.startsWith(SETTINGS_PATH_PREFIX);
}

function CenteredPage({ children }: { children: ReactNode }) {
  return <div className="flex min-h-svh flex-col items-center justify-center gap-4 p-4">{children}</div>;
}

/** The site chrome every signed-in page shares: top nav, content, footer. */
function SiteShell({ user, children }: { user: User; children: ReactNode }) {
  const { navigate } = useRouter();
  return (
    <div className="flex h-svh flex-col">
      <Header user={user} onOpenSettings={() => navigate(SETTINGS_PATH)} />
      <main className="min-h-0 flex-1 overflow-y-auto">{children}</main>
    </div>
  );
}

function App() {
  const setup = useSetupState();
  const initialized = setup.data?.initialized ?? false;
  const me = useCurrentUser(setup.isSuccess && initialized);
  const { pathname, search, replace } = useRouter();

  const isSignedOut = setup.isSuccess && initialized && me.isSuccess && !me.data;
  const isSignedIn = setup.isSuccess && initialized && me.isSuccess && !!me.data;

  // Every page needs a session (ADR-0047): a signed-out visitor is sent to
  // sign in, and once signed in is sent on to the page they asked for. A
  // session that ends while a page is open arrives here the same way.
  // `replace`, not `navigate` — these are corrections, not history the back
  // button steps through.
  useEffect(() => {
    if (isSignedIn && pathname === LOGIN_PATH) replace(returnPath(search, window.location.origin));
    else if (isSignedOut && pathname !== LOGIN_PATH) {
      const query = search.toString();
      replace(loginPath(query ? `${pathname}?${query}` : pathname));
    }
  }, [isSignedIn, isSignedOut, pathname, search, replace]);

  if (setup.isLoading || me.isLoading)
    return (
      <CenteredPage>
        <Spinner className="size-6" />
      </CenteredPage>
    );

  if (setup.isSuccess && !initialized) {
    return (
      <CenteredPage>
        <BootstrapForm />
      </CenteredPage>
    );
  }

  // A generated password that hasn't been replaced yet blocks every other
  // route (docs/data-model.md) — there is nothing else to offer until it is.
  if (isSignedIn && me.data?.must_change_password) {
    return (
      <CenteredPage>
        <ChangePasswordRequired />
      </CenteredPage>
    );
  }

  if (pathname === LOGIN_PATH) {
    return isSignedIn ? <CenteredPage>{null}</CenteredPage> : <LoginForm />;
  }

  // Signed out, the effect above is already on its way to the login page.
  if (!me.data) {
    return (
      <CenteredPage>
        {(setup.isError || me.isError) && (
          <p className="text-sm text-destructive">Could not reach the Registry. Reload the page to try again.</p>
        )}
      </CenteredPage>
    );
  }

  return (
    <SiteShell user={me.data}>
      {isSettingsPath(pathname) ? (
        <div className="mx-auto w-full max-w-[1200px] px-7 pt-6 pb-10">
          <SettingsPage user={me.data} />
        </div>
      ) : (
        <SkillsPanel role={me.data.role} />
      )}
    </SiteShell>
  );
}

export default App;
