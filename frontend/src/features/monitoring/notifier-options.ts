/**
 * Vocabularies and copy for the notifier editor. These values stay colocated
 * until notifier capabilities become backend-owned metadata.
 */

import type { FilterOption } from "@/components/dashboard/FilterSelect";

export const DEFAULT_WEBHOOK_TIMEOUT = 20;

/** Authentication types currently exposed by the notifier editor. */
export const AUTH_TYPES: FilterOption[] = [
  { id: "none", label: "None" },
  { id: "bearer", label: "Bearer Token" },
  { id: "basic", label: "Basic Auth" },
  { id: "api-key", label: "API Key" },
];

export const SLACK_SETUP_STEPS = [
  "Go to your Slack workspace and navigate to",
  "Create a new app or select an existing one",
  'Enable "Incoming Webhooks" in Features',
  "Add a new webhook to your workspace and select the channel",
  "Copy the Webhook URL and paste it below",
];

export const SLACK_APPS_URL = "https://api.slack.com/apps";
