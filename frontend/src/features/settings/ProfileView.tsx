"use client";

/**
 * Settings → Profile. Name, the read-only account email, and account deletion.
 */

import { useState } from "react";
import { cn } from "@/lib/utils";
import { Field, SETTINGS_INPUT, SettingsCard, SettingsHeader } from "./SettingsShell";
import { useSettings } from "@/features/settings/use-settings";

export function ProfileView() {
  const { settings, hydrated, patchProfile } = useSettings();
  const profile = settings.profile;
  const [confirmEmail, setConfirmEmail] = useState("");

  if (!hydrated) {
    return (
      <>
        <SettingsHeader title="Profile" />
        <div className="grow" />
      </>
    );
  }

  return (
    <>
      <SettingsHeader title="Profile" />

      <div className="hide-scrollbar grow overflow-y-auto p-4">
        <div className="mx-auto w-full max-w-[1000px] space-y-5">
          <SettingsCard title="Name" description="Change the first and last name shown across Acalys.">
            <Field label="First name" htmlFor="profile-first">
              <input
                id="profile-first"
                value={profile.firstName}
                onChange={(e) => patchProfile({ firstName: e.target.value })}
                className={SETTINGS_INPUT}
              />
            </Field>
            <Field label="Last name" htmlFor="profile-last">
              <input
                id="profile-last"
                value={profile.lastName}
                onChange={(e) => patchProfile({ lastName: e.target.value })}
                className={SETTINGS_INPUT}
              />
            </Field>
            <div className="mt-5 flex justify-end">
              <button
                type="button"
                className="h-9 cursor-pointer rounded-md bg-teal-600 px-5 text-sm font-medium text-white transition-colors hover:bg-teal-500"
              >
                Save
              </button>
            </div>
          </SettingsCard>

          <SettingsCard title="Settings" description="Customize your account details.">
            <Field label="Email" htmlFor="profile-email">
              <input
                id="profile-email"
                readOnly
                value={profile.email}
                className={cn(SETTINGS_INPUT, "cursor-not-allowed text-white/45")}
              />
            </Field>
          </SettingsCard>

          <SettingsCard
            danger
            title="Delete Account"
            description="Permanently remove your account and all its contents. Upon deletion of your account, any orgs without any members will be deleted immediately. Neither the account, nor the orgs will be recoverable. Proceed with caution."
          >
            <p className="mt-5 text-sm text-white/85">
              To confirm, please type your email address:{" "}
              <span className="font-semibold text-white">{profile.email}</span>
            </p>
            <div className="mt-4">
              <label htmlFor="confirm-email" className="mb-2 block text-sm font-medium text-white">
                Email
              </label>
              <input
                id="confirm-email"
                value={confirmEmail}
                onChange={(e) => setConfirmEmail(e.target.value)}
                placeholder="Enter your email"
                className={SETTINGS_INPUT}
              />
            </div>
            <button
              type="button"
              disabled={confirmEmail !== profile.email}
              className="mt-4 h-10 w-full cursor-pointer rounded-md bg-red-600/80 text-sm font-medium text-white transition-colors hover:bg-red-600 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Delete Account
            </button>
          </SettingsCard>
        </div>
      </div>
    </>
  );
}
