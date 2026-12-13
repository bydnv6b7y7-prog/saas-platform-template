#!/usr/bin/env bash
set -euo pipefail
if [ "${GITHUB_REF}" != "refs/heads/main" ]; then
  echo "Production releases must run from main; got ${GITHUB_REF}."
  exit 1
fi
if [ "${DEPLOY_STAGE}" != "production" ] && [ "${DEPLOY_STAGE}" != "staging" ]; then
  echo "DEPLOY_STAGE must be production or staging."
  exit 1
fi
required=(
  VITE_BRAND_NAME
  VITE_SERVER_URL
  VITE_WEB_URL
  DOKPLOY_URL
  DOKPLOY_API_KEY
  DOKPLOY_MIGRATION_APPLICATION_ID
  DOKPLOY_SERVER_APPLICATION_ID
  DOKPLOY_WEB_APPLICATION_ID
  DOCKER_REGISTRY_USERNAME
  DOCKER_REGISTRY_PASSWORD
)
if [[ ",${REQUIRED_INTEGRATIONS}," == *",posthog,"* ]]; then
  required+=(POSTHOG_PROJECT_TOKEN)
fi
if [ "${REQUIRE_WORKER:-false}" = "true" ]; then
  required+=(DOKPLOY_WORKER_APPLICATION_ID)
fi
for name in "${required[@]}"; do
  if [[ ! "${!name:-}" =~ [^[:space:]] ]]; then
    echo "Missing required production configuration: ${name}."
    exit 1
  fi
done
for name in VITE_SERVER_URL VITE_WEB_URL DOKPLOY_URL VITE_POSTHOG_HOST POSTHOG_HOST; do
  if [[ ! "${!name}" =~ ^https://[^[:space:]]+$ ]]; then
    echo "${name} must be an explicit HTTPS URL."
    exit 1
  fi
done
for name in VITE_POSTHOG_HOST POSTHOG_HOST; do
  if [[ ! "${!name}" =~ ^https://[^/[:space:]?#]+/?$ ]]; then
    echo "${name} must be an HTTPS origin without a path, query, or fragment."
    exit 1
  fi
done
if [ -n "${POSTHOG_PROJECT_TOKEN:-}" ]; then
  if [[ ! "${POSTHOG_PROJECT_TOKEN}" =~ ^phc_[A-Za-z0-9_-]{20,}$ ]]; then
    echo "POSTHOG_PROJECT_TOKEN must be a PostHog project token."
    exit 1
  fi
  browser_posthog_host="$(printf '%s' "${VITE_POSTHOG_HOST%/}" | tr '[:upper:]' '[:lower:]')"
  server_posthog_host="$(printf '%s' "${POSTHOG_HOST%/}" | tr '[:upper:]' '[:lower:]')"
  browser_default="$(printf '%s' "${POSTHOG_BROWSER_DEFAULT%/}" | tr '[:upper:]' '[:lower:]')"
  if [[ "${browser_posthog_host}" == "${server_posthog_host}" ]]; then
    echo "Browser PostHog proxy and server ingestion origins must remain separate."
    exit 1
  fi
  if [[ "${server_posthog_host}" == "${browser_default}" ]]; then
    echo "POSTHOG_HOST must use direct server ingestion, not the browser proxy."
    exit 1
  fi
fi
if [[ ! "${IMAGE_NAMESPACE}" =~ ^[a-z0-9][a-z0-9._-]*$ ]]; then
  echo "IMAGE_NAMESPACE is not a valid lowercase GHCR namespace."
  exit 1
fi
if [ "${VITE_ENABLE_INDEXING}" != "true" ] && [ "${VITE_ENABLE_INDEXING}" != "false" ]; then
  echo "PRODUCTION_ENABLE_INDEXING must be true or false."
  exit 1
fi
