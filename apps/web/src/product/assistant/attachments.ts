import type { CopilotChat } from "@copilotkit/react-core/v2";
import {
  ASSISTANT_ATTACHMENT_PATH_PREFIX,
  assistantAttachments,
} from "@northwind/product/assistant-contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, type ComponentProps } from "react";
import { toast } from "sonner";

import { getApiBaseURL } from "@/lib/api-url";
import { useTRPC, useTRPCClient } from "@/utils/trpc";

type ChatAttachmentsConfig = NonNullable<
  ComponentProps<typeof CopilotChat>["attachments"]
>;

function formatAcceptedTypes(mimeTypes: readonly string[]): string {
  const labels = mimeTypes.map((type) => {
    if (type === "image/png") return "PNG";
    if (type === "image/jpeg") return "JPEG";
    if (type === "image/webp") return "WebP";
    if (type === "application/pdf") return "PDF";
    return type;
  });
  return labels.join(", ");
}

/**
 * Direct-to-object-storage chat attachments (zero base64).
 * Stays disabled when object storage is unconfigured or the account is text-only.
 */
export function useAssistantAttachments(
  acceptedMimeTypes: readonly string[],
  enabled: boolean,
): ChatAttachmentsConfig {
  const trpc = useTRPC();
  const trpcClient = useTRPCClient();
  const queryClient = useQueryClient();

  const supportedMimeTypes = useMemo(
    () =>
      acceptedMimeTypes.filter((mimeType) =>
        Object.hasOwn(assistantAttachments.types, mimeType),
      ),
    [acceptedMimeTypes],
  );
  const canAttach = enabled && supportedMimeTypes.length > 0;
  const acceptedLabel = useMemo(
    () => formatAcceptedTypes(supportedMimeTypes),
    [supportedMimeTypes],
  );

  return useMemo<ChatAttachmentsConfig>(
    () => ({
      enabled: canAttach,
      accept: supportedMimeTypes.join(","),
      maxSize: assistantAttachments.maxBytes,
      maxConcurrentUploads: 2,
      onUpload: async (file: File) => {
        if (!supportedMimeTypes.includes(file.type)) {
          throw new Error(
            acceptedLabel
              ? `Supported formats: ${acceptedLabel}.`
              : "Attachments are currently unavailable.",
          );
        }
        if (file.size < 1 || file.size > assistantAttachments.maxBytes) {
          const maxMb = Math.round(assistantAttachments.maxBytes / (1024 * 1024));
          throw new Error(`Attachment exceeds the ${maxMb} MB limit.`);
        }

        let ticket: {
          id: string;
          url: string;
        };
        try {
          ticket = await trpcClient.assistantAttachments.reserve.mutate({
            contentType: file.type,
            byteLength: file.size,
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : "";
          if (reason === "quota") {
            throw new Error(
              "Attachment storage quota reached. Delete old conversations or upgrade your plan.",
            );
          }
          if (reason === "size") {
            const maxMb = Math.round(assistantAttachments.maxBytes / (1024 * 1024));
            throw new Error(`Attachment exceeds the ${maxMb} MB limit.`);
          }
          if (reason === "unavailable") {
            throw new Error("Attachments are switched off on this server.");
          }
          throw new Error("Could not reserve attachment upload. Try again.");
        }

        // The browser sets Content-Length from the file; the signature requires both to match.
        const put = await fetch(ticket.url, {
          method: "PUT",
          headers: { "Content-Type": file.type },
          body: file,
        }).catch(() => null);
        if (!put?.ok) {
          throw new Error(
            "Failed to upload file directly to object storage. Check your connection and try again.",
          );
        }

        let confirmed: { id: string; contentType: string };
        try {
          confirmed = await trpcClient.assistantAttachments.confirm.mutate({
            id: ticket.id,
          });
        } catch {
          throw new Error("Uploaded file could not be verified. Try again.");
        }

        void queryClient.invalidateQueries({
          queryKey: trpc.assistantAttachments.usage.queryKey(),
        });

        const stableUrl = `${getApiBaseURL()}${ASSISTANT_ATTACHMENT_PATH_PREFIX}/${confirmed.id}`;
        return {
          type: "url",
          value: stableUrl,
          mimeType: confirmed.contentType,
          metadata: {
            filename: file.name,
            objectId: confirmed.id,
          },
        };
      },
      onUploadFailed: (failure) => {
        if (failure.reason === "invalid-type") {
          toast.error(
            acceptedLabel
              ? `Supported formats: ${acceptedLabel}.`
              : "This file type is not supported.",
          );
          return;
        }
        if (failure.reason === "file-too-large") {
          const maxMb = Math.round(assistantAttachments.maxBytes / (1024 * 1024));
          toast.error(`File too large (max ${maxMb} MB).`);
          return;
        }
        toast.error(failure.message);
      },
    }),
    [acceptedLabel, canAttach, queryClient, supportedMimeTypes, trpc, trpcClient],
  );
}
