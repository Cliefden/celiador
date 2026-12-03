import type { Metadata } from "next";
import { pageMetadata } from "@/lib/metadata";
import { LegalPage } from "../legal/legal";

export const metadata: Metadata = pageMetadata({
  path: "/privacy",
  title: "Privacy Policy",
  description:
    "How Celiador handles your data.",
});

export default function PrivacyPage() {
  return (
    <LegalPage title="Privacy Policy" updated="Preview">
      <p>
        Celiador is built privacy-first, and we state our data practices plainly — no two-mode
        toggle where the honest default is the one you have to find and turn on. This page
        summarizes how we handle your information; the full policy will be published before general
        availability.
      </p>

      <h2>We never train on your code</h2>
      <p>
        Unconditionally. There is no setting that changes this and no tier where it flips. We do not
        use your source code, prompts, or editor actions to train models — ours or anyone&rsquo;s.
      </p>

      <h2>Your code stays local unless you run in the cloud</h2>
      <p>
        By default Celiador runs the coding agent on your own machine against your local workspace.
        Your repository is not uploaded, and we do not build or store a server-side index or
        embeddings of your codebase. Only the specific context an agent request needs is sent for
        that request.
      </p>
      <p>
        A cloud run is different. It only happens for a repository you connected to Celiador&rsquo;s
        GitHub App: when you start a task for it and none of your editors with that repository is
        online, our server clones it, using the access you granted the App, and the agent works on
        that copy. The copy is kept after the run so you can browse its files
        and continue the session from your phone. It is deleted when you delete the session, when you
        delete your account, or once the session has been idle for 7 days.
      </p>

      <h2>How AI requests work</h2>
      <p>
        You never hold a model key, and your editor never talks to the model provider directly.
        Requests are proxied through the Celiador daemon, which holds a shared key and forwards your
        messages to the AI provider for that single request. We don&rsquo;t retain those requests to
        train on them. When you run an agent in the cloud instead of locally, it executes in an
        isolated workspace of its own (see above for how long that copy is kept).
      </p>

      <h2>What we store</h2>
      <p>
        <strong>Account:</strong> the minimum to run your account — an identifier and email, used to
        authenticate you and to send only the product updates you opt into.
      </p>
      <p>
        <strong>Chat history:</strong> so your conversations are available across your devices, we
        store your agent chat history on our server, tied to your account. You can delete individual
        chats, or delete your whole account to remove everything.
      </p>
      <p>
        <strong>Usage:</strong> we meter per-account agent usage against your plan&rsquo;s limits.
        Those numbers are shown back to you, in full, inside the app — the same figures we enforce.
      </p>

      <h2 id="waitlist">Waitlist and &ldquo;get notified&rdquo; sign-ups</h2>
      <p>
        When you leave your email on this site (for example to hear when the Windows build ships),
        we store only that address, which list you asked for, and when you signed up and confirmed.
        We don&rsquo;t store your IP address or browser details with it. We first send one email
        with a confirmation link; you are on the list only after you click it, and an unconfirmed
        sign-up is deleted after 7 days. We use the address only to email you about what you signed
        up for, and we don&rsquo;t sell it or share it with anyone else.
      </p>
      <p>
        Every email has an unsubscribe link. Using it deletes your address from our records, not
        just from the mailing. You can also write to{" "}
        <a href="mailto:hello@celiador.ai">hello@celiador.ai</a> to have it removed or to ask what
        we hold.
      </p>

      <h2>Product telemetry</h2>
      <p>
        The editor can send a small amount of anonymous usage data so we know which features are
        used and which crash. It goes to TelemetryDeck, a privacy-first analytics service hosted in
        the EU. What is sent: the event name (for example &ldquo;a run was started from the
        phone&rdquo;), the app version, your operating system version and CPU architecture, and a
        one-way hash of a random machine identifier. What is never sent: your code, file names,
        paths, prompts, chat content, error messages, stack traces, workspace or repository names,
        your email, or anything that identifies you. Crash reports carry only the error&rsquo;s type
        and a count.
      </p>
      <p>
        The editor asks on first launch, and the standard <code>telemetry.telemetryLevel</code>
        setting turns it down or off at any time (<code>&ldquo;off&rdquo;</code> stops every
        signal). The iPhone app reports into the same TelemetryDeck app with the same rules: a
        handful of its own events (a run started from the phone, a steering command by kind, a pull
        request opened, a sign-in), the app and iOS versions, the device model, and a one-way hash
        of Apple&rsquo;s per-app vendor identifier. Its &ldquo;Share anonymous usage data&rdquo;
        switch in Account turns it off.
      </p>

      <h2>Deleting your data</h2>
      <p>
        Deleting your account is self-service and permanent. It removes your account, profile, stored
        chat history, push registrations, and any cloud-run workspaces — not just a flag that hides
        them.
      </p>

      <h2>No model key on your machine</h2>
      <p>
        The editor and the iPhone app never hold a model-provider key. Every model request goes
        through our server, which holds the key, meters your usage against the published limits,
        and forwards the request to Anthropic under their API terms. Bringing your own key is not
        offered today; if that changes, this page will say so before it ships.
      </p>
    </LegalPage>
  );
}
