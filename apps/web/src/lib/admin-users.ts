import { queryOptions } from "@tanstack/react-query";
import {
  adminBanUserSchema,
  deletionReceiptSchema,
  adminCreateUserSchema,
  adminUpdateUserSchema,
  ADMIN_USER_PASSWORD_MAX_LENGTH,
  ADMIN_USER_PASSWORD_MIN_LENGTH,
  type AdminUserDetails,
  normalizeAdminUserEmail,
} from "@northwind/auth/admin-user-contract";

import { authClient } from "./auth-client";

import type { AdminOutputs } from "./admin-pages";

export type AdminUser = AdminOutputs["adminUsers"]["list"]["users"][number];

export type AdminUserFormValues = Omit<AdminUserDetails, "role"> & {
  role: string;
};

export function adminUsersQueryKey(adminUserId: string) {
  return ["better-auth", "admin", "users", adminUserId] as const;
}

export function getAdminUserChanges(
  user: AdminUserFormValues,
  draft: AdminUserFormValues,
) {
  const normalized = {
    ...draft,
    name: draft.name.trim(),
    email: normalizeAdminUserEmail(draft.email),
  };
  const changes = Object.fromEntries(
    (Object.keys(normalized) as (keyof AdminUserFormValues)[])
      .filter((key) => normalized[key] !== user[key])
      .map((key) => [key, normalized[key]]),
  );
  // A new email has its own verification decision, even if the checkbox matches the old email.
  if (normalized.email !== user.email)
    changes.emailVerified = normalized.emailVerified;
  return changes;
}

export function updateAdminUserEmail(
  values: AdminUserFormValues,
  email: string,
): AdminUserFormValues {
  return {
    ...values,
    email,
    emailVerified:
      normalizeAdminUserEmail(email) === normalizeAdminUserEmail(values.email)
        ? values.emailVerified
        : false,
  };
}

export async function createAdminUser(
  input: AdminUserFormValues & { password: string },
) {
  const parsed = adminCreateUserSchema.safeParse(input);
  if (!parsed.success) throw new Error(parsed.error.issues[0]!.message);
  const { emailVerified, ...fields } = parsed.data;
  const response = await authClient.admin.createUser({
    ...fields,
    data: { emailVerified },
  });
  if (response.error)
    throw new Error(response.error.message || "User could not be created.");
  if (!response.data?.user) throw new Error("User could not be created.");
  return response.data.user;
}

export async function updateAdminUser({
  userId,
  data,
}: {
  userId: string;
  data: Record<string, unknown>;
}) {
  const parsed = adminUpdateUserSchema.safeParse(data);
  if (!parsed.success) throw new Error(parsed.error.issues[0]!.message);
  const response = await authClient.admin.updateUser({
    userId,
    data: parsed.data,
  });
  if (response.error)
    throw new Error(response.error.message || "User could not be updated.");
  if (!response.data) throw new Error("User could not be updated.");
  return response.data;
}

export async function deleteAdminUser(userId: string) {
  const response = await authClient.admin.removeUser({ userId });
  if (response.error)
    throw new Error(response.error.message || "User could not be deleted.");
  const receipt = deletionReceiptSchema.safeParse(response.data);
  if (!receipt.success) throw new Error("Deletion status unknown. Refresh the account before taking further action.");
  return receipt.data;
}

export async function banAdminUser(input: {
  userId: string;
  banReason?: string;
  banExpiresInSeconds?: number;
}) {
  const parsed = adminBanUserSchema.safeParse(input);
  if (!parsed.success) throw new Error(parsed.error.issues[0]!.message);
  const response = await authClient.admin.banUser({
    userId: parsed.data.userId,
    ...(parsed.data.banReason ? { banReason: parsed.data.banReason } : {}),
    ...(parsed.data.banExpiresInSeconds !== undefined
      ? { banExpiresIn: parsed.data.banExpiresInSeconds }
      : {}),
  });
  if (response.error)
    throw new Error(response.error.message || "User could not be banned.");
  if (!response.data?.user) throw new Error("Ban not confirmed.");
  return response.data;
}

export async function unbanAdminUser(userId: string) {
  const response = await authClient.admin.unbanUser({ userId });
  if (response.error)
    throw new Error(response.error.message || "User could not be unbanned.");
  if (!response.data?.user) throw new Error("Unban not confirmed.");
  return response.data;
}

export async function setAdminUserPassword(input: {
  userId: string;
  newPassword: string;
}) {
  if (
    input.newPassword.length < ADMIN_USER_PASSWORD_MIN_LENGTH ||
    input.newPassword.length > ADMIN_USER_PASSWORD_MAX_LENGTH
  ) {
    throw new Error(
      `Use ${ADMIN_USER_PASSWORD_MIN_LENGTH}–${ADMIN_USER_PASSWORD_MAX_LENGTH} characters for the password.`,
    );
  }
  const response = await authClient.admin.setUserPassword({
    userId: input.userId,
    newPassword: input.newPassword,
  });
  if (response.error)
    throw new Error(response.error.message || "Password could not be updated.");
  if (response.data?.status !== true) throw new Error("Password update not confirmed.");
  return response.data;
}

export async function revokeAllAdminUserSessions(userId: string) {
  const response = await authClient.admin.revokeUserSessions({ userId });
  if (response.error)
    throw new Error(response.error.message || "Sessions could not be revoked.");
  if (response.data?.success !== true) throw new Error("Session revocation not confirmed.");
  return response.data;
}

export async function impersonateAdminUser(userId: string) {
  const response = await authClient.admin.impersonateUser({ userId });
  if (response.error)
    throw new Error(response.error.message || "Could not start impersonation.");
  if (!response.data?.session || response.data.user?.id !== userId) throw new Error("Could not confirm impersonation.");
  return response.data;
}

export type AdminUserSearchField = "email" | "name" | "id";

export type AdminUserSearch = {
  field: AdminUserSearchField;
  value: string;
};

export function createAdminUserSearch(
  field: AdminUserSearchField,
  value: string,
): AdminUserSearch | null {
  const normalized = value.trim().replace(/\s+/g, " ");
  return normalized ? { field, value: normalized } : null;
}

export function adminUsersQueryOptions({
  adminUserId,
  page,
  search,
}: {
  adminUserId: string;
  page: number;
  search: AdminUserSearch | null;
}) {
  const pageIndex = Math.max(0, Math.trunc(page));
  const normalizedSearch = search
    ? createAdminUserSearch(search.field, search.value)
    : null;

  return queryOptions({
    queryKey: [
      ...adminUsersQueryKey(adminUserId),
      { page: pageIndex, search: normalizedSearch },
    ],
    retry: false,
  });
}
