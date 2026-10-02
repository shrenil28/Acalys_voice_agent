# Emergency calling and regulated numbers

Status: policy approved by the owner on 2026-10-02 (T7 slice 3). Emergency numbers are refused
(3a). Campaigns have a customer-set calling window (3b). Acalys does not enforce calling-hour law.

This is Acalys' product policy, not legal advice. Each customer remains responsible for complying
with the laws that apply to their calls.

## Acalys is not an emergency-calling service

Acalys places and answers calls for AI assistants. It does not provide emergency calling: it has
no caller location (no E911/NG112 address), no routing to emergency answering points, and no
guarantee of service. An AI assistant must never stand between a person and an emergency line.

So Acalys **refuses** every emergency number, everywhere one can enter:

| Where | What happens | Code |
| --- | --- | --- |
| Outbound Call or Campaign customer number | Refused when the Call or Campaign is saved, and again at admission and at dial time | `EMERGENCY_NUMBER_REFUSED` (422), validation message on `number` |
| transferCall Tool destination (phone or SIP user part) | Refused when the Tool is saved; a stored one is unresolvable at call time | validation message on `phoneNumber`/`sipUri`; `transfer_destination_emergency` |
| Live transfer policy check | Refused before anything rings | `transfer_destination_emergency` |
| A number's fallback destination | Refused when saved, and skipped at call time | validation message on `fallbackDestination`; `fallback_destination_emergency` |
| Vapi import | Transfer destinations are not imported yet; when they are, they pass the same Tool rules | n/a |

Inbound calls to a customer's own number are unaffected: a caller dialling the customer reaches
the customer's assistant as usual. If a caller says they have an emergency, the assistant should
tell them to hang up and dial their local emergency number. Customers should put that in their
assistant's instructions.

### How a number is recognised

Code: `backend/src/modules/telephony/emergency-numbers.ts`.

- **Exact match only.** A destination is an emergency number when it is exactly
  `+<country code><emergency code>` for an entry in the table, or a bare universal code. A prefix
  is never matched, because national codes would swallow real numbers (`+91 11 2...` is a Delhi
  landline). Every table entry is at most 8 digits long with its country code, shorter than any
  real subscriber number in those countries.
- **Universal codes** (112, 911, 999, 000) are refused with or without a country code, including
  as a SIP user part (`sip:911@pbx`).
- **National codes** (for example 100, 101, 102 and 108 in India, or 15, 17 and 18 in France) are
  refused only with their country code. Without it they are ordinary PBX extensions, and
  `sip:101@pbx` keeps working.
- **NANP** `+1911...` and `+1933...` are refused as prefixes: N11 and 933 are never real area codes.
- International-prefix forms (`00 44 999`, `011 44 999`) and visual separators are normalised first.

The table covers the US/Canada, India, the UK, the EU countries most often dialled, and the other
large markets. A missing entry is a gap to add; an entry cannot block a real number. It is
reviewed at carrier certification.

**Known limit.** DTMF digits pressed after a transfer answers (a Tool's `extension`) are not
inspected. A customer PBX that dials out on keypad input is outside what Acalys can see.

## Regulated calling: what is the customer's responsibility

Acalys does **not** scrub do-not-call lists, collect or certify consent, or register senders. These
remain the customer's responsibility in every country:

| Country | Rules the customer must follow (non-exhaustive) | What Acalys enforces |
| --- | --- | --- |
| United States | TCPA (prior express consent for autodialled and AI-voice calls; FCC 2024 ruling: AI voices are "artificial"), federal 8:00-21:00 callee-local calling hours and stricter state hours, National and state DNC registries, state two-party recording consent (for example CA, FL, PA, WA) | Emergency refusal only; a Campaign calling window is available but is the customer's schedule |
| Canada | CRTC Unsolicited Telecommunications Rules (including calling hours), National DNCL, ADAD rules | As above |
| India | TRAI TCCCPR 2018 (DLT registration of headers, templates and consent; promotional calls only from the designated series; calling hours), NCPR/DND preferences | Indian numbers carried only from an India-hosted LiveKit project (T6); as above |
| United Kingdom | PECR (TPS/CTPS screening, consent for automated calls), Ofcom persistent-misuse policy, UK GDPR | As above |
| European Union | ePrivacy rules as implemented nationally, GDPR (lawful basis, recording notice) | As above |

SMS sender registration (US 10DLC and toll-free verification, India DLT) belongs to the SMS slice
and is decided there.

## Calling hours (slice 3b)

**Decision (owner, 2026-10-02): exact parity with Vapi and Retell.** Neither platform, nor Bland,
enforces calling hours in each callee's local time; the customer sets a window. An earlier
decision to enforce US/Canada 8:00-21:00 and India 9:00-21:00 by default was replaced by this one,
after that research. (An accurate per-area-code time-zone table was also unavailable: NANPA's site
refuses the owner's connection.)

- **Campaign `callTimeWindow`**, the shape of Retell's batch-call `call_time_window`:
  `{windows: [{start, end}], timezone, days?}`. Windows are half-open `[start, end)` in minutes
  since local midnight and never cross midnight; `timezone` is one IANA zone for the whole
  campaign and is required (Retell defaults to America/Los_Angeles; Acalys never assumes a zone);
  `days` lists weekdays and defaults to every day. Fixed after creation and inherited by a
  duplicate.
- **Behaviour.** Contacts are claimed only while the campaign's local time is inside the window,
  by the database clock, and checked again just before each Call is created. Outside it they stay
  pending, use no dispatch attempt, and are dialled once it opens. The campaign's `latestAt`
  deadline still ends it.
- **Not a compliance control.** It does not look at each contact's own time zone. A campaign with
  contacts in several zones should be split, one campaign per zone, as Retell recommends.
- **Not applied** to single API Calls, transfers or number fallbacks (no platform researched does).
- **Dashboard.** The Campaign wizard's Schedule step has a "Calling hours" toggle (off by default)
  with daily hours, weekdays and the timezone, and says plainly that it is not a legal check.
