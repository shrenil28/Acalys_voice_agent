"use client";

import { Dropdown } from "../assistants/panel-primitives";
import { TextField } from "./phone-number-fields";
import { accountFieldId, type AccountCredentialField } from "./provider-account-fields";

/** A carrier's credential fields as inputs, keyed by `accountFieldId`. Values are the caller's state. */
export function CredentialFieldsForm({
  idPrefix,
  fields,
  values,
  onChange,
}: {
  idPrefix: string;
  fields: readonly AccountCredentialField[];
  values: Readonly<Record<string, string>>;
  onChange: (id: string, value: string) => void;
}) {
  return (
    <>
      {fields.map((field) => {
        const id = accountFieldId(field);
        return field.options ? (
          <div key={id}>
            <span className="mb-2 block text-sm font-medium text-white">{field.label}</span>
            <Dropdown
              value={values[id] ?? ""}
              options={field.options}
              onChange={(value) => onChange(id, value)}
              ariaLabel={field.label}
              placeholder={field.placeholder}
              triggerClassName="h-10 border-zinc-800 bg-neutral-900 hover:border-zinc-700"
            />
            {field.hint ? <p className="mt-2 text-xs text-white/40">{field.hint}</p> : null}
          </div>
        ) : (
          <TextField
            key={id}
            id={`${idPrefix}-${id}`}
            label={field.label}
            type={field.secret ? "password" : "text"}
            value={values[id] ?? ""}
            placeholder={field.placeholder}
            hint={field.hint}
            onChange={(value) => onChange(id, value)}
          />
        );
      })}
    </>
  );
}
