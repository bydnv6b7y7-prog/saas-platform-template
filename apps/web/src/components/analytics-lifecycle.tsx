import { useQuery } from "@tanstack/react-query";
import { adminAccessQueryOptions } from "@/lib/admin-access";
import { useEffect } from "react";
import { useLocation } from "@tanstack/react-router";

import {
  allowsProductAnalytics,
  captureAnalyticsPageview,
  disableAnalytics,
  suspendAnalyticsIdentity,
} from "@/lib/analytics";
import { authClient } from "@/lib/auth-client";
import { useAnalyticsConsent } from "@/lib/use-analytics-consent";

export function AnalyticsLifecycle() {
  const session = authClient.useSession();
  const impersonatedBy = session.data?.session.impersonatedBy;
  const consent = useAnalyticsConsent();
  const pathname = useLocation({ select: (location) => location.pathname });

  const userId = session.data?.user.id;
  const canObserve = allowsProductAnalytics(pathname, impersonatedBy);
  const access = useQuery({
    ...adminAccessQueryOptions(userId ?? "anonymous"),
    enabled: !!userId && consent === "granted" && canObserve,
  });
  const excluded = !!userId && (access.data !== false || access.isError);

  useEffect(() => {
    if (consent !== "granted") disableAnalytics();
  }, [consent]);

  useEffect(() => {
    if (consent !== "granted" || session.isPending || session.error || !canObserve || excluded) {
      suspendAnalyticsIdentity();
      return;
    }
    captureAnalyticsPageview(session.data?.user.id);
  }, [
    consent,
    pathname,
    canObserve,
    excluded,
    session.data?.user.id,
    session.error,
    session.isPending,
  ]);

  return null;
}
