# DisasterLink physical-device verification

Use this checklist for the final device pass after implementation. The pending Phase 3 account-switch test and Phase 4 map tests can share one session. Add the Phase 5 accessibility and Phase 6 release checks when their candidate is ready. Record a result only for the build and device tested.

## Setup

- Use an authorized nonproduction build and synthetic accounts, reports, locations, and media. Record the exact build or commit, backend fixture version, device model, OS version, network, and any accessibility settings.
- Prepare **Resident A** and **Resident B**, two separate active Resident accounts on the same phone. Also prepare a **BDRRMO officer** assigned to the fixture barangay, a **BDRRMO officer** from a different barangay, an **MDRRMO/MITCOM municipal officer**, and a **Mayor**. An Admin signs in only if an approved scenario explicitly calls for that role.
- The test environment operator prepares the upload hold, map fixtures, simulated request failures, withdrawn-publication fixture, and any diagnostics. The operator records server receipt and network results. The phone tester records what appears and how the controls respond.
- A blocked fixture makes its case **Not exercised**. Record which fixture is missing. iPhone delivery-screen recovery already passed on `a14f9a1`. Repeat it on the final build if reporting, permissions, or navigation changes affect that path.

## 1. Pending report and shared phone — Phase 3

**Roles** Resident A, then Resident B, then Resident A.

The Android recovery workflow runs this sequence with a disposable backend and two synthetic Residents. Its CI result checks the waiting screen, B's empty report workspace and contributions after restart, and a single server receipt with the original operation ID and photo for A. The iPhone check below still needs a phone-reachable test fixture. Capture receipt-before-cleanup evidence separately for that run.

1. Keep Wi-Fi or mobile data on. Sign in as Resident A, submit a synthetic report with a photo, and wait for the operator to confirm that the fixture is holding that upload. Wait for the delivery screen to show a pending or waiting state.
   **Expected** The report waits on the phone and the photo remains recoverable. Sign-in remains available over the network.
2. Tap **Continue in app**, sign out of A, and sign in as B on the same phone. Open the report form and the map. Close and reopen the app as B.
   **Expected** B cannot see A's report, photo, pending pin, or retry action. The operator sees no request to send A's report under B. Complete the held attempt with a retryable failure while B is active.
3. Sign back in as A. Have the operator release the hold and allow auto-retry, or use the retry action once if needed. Close and reopen the app after delivery.
   **Expected** The original report arrives exactly once under A. The operator confirms that the local durable receipt came before evidence cleanup. No second send occurs after restart.
4. On the final build, confirm the delivery and recovery controls remain reachable after returning from the background. If a capture, account, or submission change invalidates earlier evidence, repeat the relevant offline draft, interrupted photo/video, and rejection-recovery cases from the Phase 3 handoff.
   **Expected** The same verified owner regains the correct waiting or recovery screen, can exit it, and can recover the saved evidence. An unavailable connection produces a waiting or retry state. Show success only after confirmation.

## 2. Official response queues and map focus — Phase 4

**Roles** Local BDRRMO, MDRRMO/MITCOM, and a BDRRMO from another barangay for the scope check.

1. Ask the operator for more than 20 newer general reports and at least 21 queue matches with a tied timestamp near the page boundary. Include an older eligible report, an accepted municipal request, a closed local report, and an out-of-barangay report. Get the expected totals and the synthetic IDs to spot-check.
2. As the local **BDRRMO**, open the official **Map** and expand **Local Response Queue**. As **MDRRMO/MITCOM**, repeat in **Incoming Requests**.
   **Expected** The older eligible report appears in the right queue even when absent from the general marker page. The count covers all matches. Closed and foreign reports stay out of the local queue. Accepted requests stay out of the incoming municipal queue.
3. Tap **Load more reports**. Find the expected next-page report and tap its card. Open **Manage report** as BDRRMO or **Review report** as MDRRMO/MITCOM.
   **Expected** The count stays stable and tied reports appear once in order across pages. The map focuses the selected pin and retains the general marker layer. The review action opens the same report.
4. Ask the operator to fail one response-queue request, then restore it. Tap **Try again**. Repeat with a fixture that has zero matching reports. Sign in as the other barangay's **BDRRMO** and check the same synthetic report from step 2.
   **Expected** The failure shows an unavailable or retry state and the general map stays usable. **No incoming requests** or **No local reports awaiting action** appears after a successful zero-match response. The other barangay's officer cannot open the local report through their queue.

## 3. Resident map, feed, and performance — Phase 4

**Roles** Resident A for Home, Map, and Community, Resident B for the shared-phone check, and an authorized publishing officer for the withdrawal fixture.

1. For each 50-, 500-, and 5,000-post fixture set, use the same phone, network profile, and release build settings on the baseline and candidate. Open Home, the resident Map, and the Community feed. Repeat cold open, warm refresh, return to the tab, feed scrolling, and map panning. Use at least five paired runs per workload and follow the agreed performance budgets.
   **Expected** First content and refresh complete within the recorded budgets. The nearest eligible incident and valid pins remain reachable beyond the first page. Community scrolling preserves order and distinct posts. The initial map does not sign photos. A selected public pin can open its approved photo.
2. While the test post is visible on the map and in its details, have the operator withdraw it. Leave the tab and return, or background and resume. Try reopening its photo. Switch to Resident B on the same phone and check A's private pins and publication choices.
   **Expected** The withdrawn post, permitted location, and photo clear after refresh. A fresh signing request is denied. B does not inherit A's private pins or choices. The operator separately measures how long a previously issued signed URL remains usable.
3. Record the visible result and any delay or missing marker. The operator captures page, signing, preference and poll counts, including while blurred, transferred bytes, peak memory and cache entries, first content time, refresh time, sample count, median and tail time, and withdrawal delay.
   **Expected** The same permitted results are reachable on both builds. Device and network measurements are recorded independently of earlier synthetic Node results.

## 4. Accessibility — Phase 5 and release confirmation

Use VoiceOver on iPhone and TalkBack on an Android phone with normal and large system text. Report the announcement you hear, the order focus moves, and any action you cannot reach. The web verifier covers keyboard and screen-reader behavior separately.

| Role | Steps | Expected |
| --- | --- | --- |
| Test resident registering or recovering a PIN | Open the OTP screen, focus the input, try paste or autofill, make a correction, and retry an invalid or expired code. | One labeled OTP input, visible focus, a useful error announcement, and a predictable return to sign-in. |
| Resident A | Open **Report incident**, trigger a required-field error, fill the details, toggle the sharing choices, and preview and remove a synthetic attachment with the keyboard open where applicable. | Labels, choices, and errors are announced. Focus reaches the first invalid field. Media actions remain distinct and reachable. Text and controls fit at large text sizes. |
| Resident A | Use the prepared offline or upload-hold scenario. Listen while a report waits, retries, or finishes. Exit the delivery screen. | Waiting, recovery, and confirmed delivery sound different. The exit stays reachable and focus returns to a useful control. |
| Scoped BDRRMO/MDRRMO and Mayor | Navigate the report review or Mayor map with the screen reader. Open a fixture with a missing or failed preview. | Queue and map actions are reachable. Preview failure has a readable status and an available recovery action where supported. |

## 5. Final device release checks — Phase 6

| Role | Steps | Expected |
| --- | --- | --- |
| Resident A | Start a synthetic report, allow GPS, confirm the pin, add photo/video and change sharing choices. Save, restart, and reopen the draft or submitted report as appropriate. | Location, evidence, and explicit choices persist on the owning account. Public viewers see only approved details. Any pending upload or draft shows a recoverable status. |
| Scoped BDRRMO or MDRRMO with review access | Open the same report, open the full-size approved review preview, and check the fixture with a failed preview or metadata lookup. | Full-size media corresponds to the report. An unavailable attachment differs from a confirmed zero count and shows retry or clear feedback. |
| Mayor | Open the authorized map report, background and resume, then follow an approved external link while the app is already open. Return from the browser and repeat with an unavailable fixture. | The app opens the requested report on a warm link, preserves the Mayor's permitted summary, and shows an unavailable state when access is removed. Private originals and controls stay outside the Mayor's view. |
| Resident A on supported devices | Go from sign-in to **Forgot PIN** and back, then sign in. Move among Home, Map, reporting, and profile. Swipe the map panel open and closed and dismiss a detail sheet. Open an authorized external link and return. Repeat a GPS denial followed by a retry. | Navigation returns to the intended screen, GPS denial is recoverable, and entered report details are preserved in the expected flow. |
| Test resident receiving an OTP | When the provider operator is ready, receive a real test SMS on an authorized phone and confirm the registration or recovery result in the app. | The test SMS arrives and completes the intended flow. The operator exercises provider failure and records only sanitized outcomes. |

## Report results in one message

Record the case number, role, build, phone and OS, result (**Pass**, **Fail**, or **Not exercised**), action, and observed behavior. Use redacted screenshots or notes and only synthetic report references. Include one entry per role for queue and accessibility checks. Record any missing setup alongside the affected case.

The Phase 3 and Phase 4 handoffs and the workspace's `docs/active-plan.md` and `docs/implementation-audit.md` contain the acceptance requirements. Provider diagnostics, request metrics, receipt ordering, and previously issued signed URL expiry use the operator's fixtures and tools.
