import { NextResponse } from "next/server";
import { requireDb, bad, boom } from "@/lib/apiHelpers";
import { applyToPartner, applicationThrottle } from "@/lib/partners";

export const dynamic = "force-dynamic";

/**
 * A company applying to build on CAPX, or just asking to look at the data.
 *
 * Public and unauthenticated, because the whole point is that somebody who
 * does not have a key can ask for one. It creates a pending record and
 * grants nothing: no key leaves here.
 *
 * It used to mint a test key on submission, on the reasoning that a test key
 * moves no money so it could go to anyone who asked. That was wrong about
 * what a test key does — it creates customers and files their KYC documents,
 * so a form anybody could POST to was putting strangers' images into CAPX's
 * review queue before a person had read the application. Both December
 * applications did exactly that.
 *
 * Two intents still arrive here and only the covering note differs.
 * `evaluate` is somebody deciding whether the prices, volumes and
 * attestations are worth paying for; `apply` is a company asking to go live.
 * Both now wait on a person, which costs the evaluator a few hours and costs
 * CAPX nothing it was not already paying in review time.
 */
export async function POST(req: Request) {
  const gate = requireDb();
  if (gate) return gate;

  try {
    const body = await req.json().catch(() => ({}));
    const name = String(body.name ?? "").trim();
    const contactEmail = String(body.contact_email ?? "").trim().toLowerCase();
    /* Anything that is not plainly an application is treated as a look, which
       is the reading that asks less of the person and claims less to us. */
    const evaluating = String(body.intent ?? "evaluate") !== "apply";

    if (name.length < 2) {
      return bad(evaluating
        ? "Enter the name of your company or project."
        : "Enter the company's registered name.");
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contactEmail)) {
      return bad("Enter a valid contact email — this is where we reply.");
    }

    /*
     * Where it came from — recorded, and now also rate-limited on.
     *
     * x-forwarded-for is client-settable in general, but Vercel overwrites
     * it at the edge, so the leftmost entry is the client as the edge saw
     * it. That is what makes it usable for a limit here and would not be
     * true of this code running anywhere else.
     *
     * Spoofing it buys little in any case: the per-address limit is a speed
     * bump on a loop, the per-email limit still applies, and the endpoint
     * grants nothing — the worst outcome is noise in a panel a person
     * reads, which is the thing being defended rather than a way in.
     */
    const fwd = (req.headers.get("x-vercel-forwarded-for")
      ?? req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim();
    const ip = fwd || req.headers.get("x-real-ip") || null;
    const userAgent = (req.headers.get("user-agent") ?? "").slice(0, 500) || null;

    /*
     * Checked after the shape of the request, before anything is written.
     *
     * A refusal here is a 429 and says what to do about it, because the
     * person on the other end is usually someone who double-clicked or whose
     * first attempt appeared to fail — not the loop this exists to stop.
     */
    const wait = await applicationThrottle({ ip, email: contactEmail });
    if (wait) {
      return NextResponse.json({ ok: false, error: wait }, { status: 429 });
    }

    const expected = Number(body.expected_users);
    const { partner } = await applyToPartner({
      ip, userAgent,
      name,
      contactName: body.contact_name ? String(body.contact_name).trim() : undefined,
      contactEmail,
      contactPhone: body.contact_phone ? String(body.contact_phone).trim() : undefined,
      companyReg: body.company_reg ? String(body.company_reg).trim() : undefined,
      country: body.country ? String(body.country).trim() : undefined,
      website: body.website ? String(body.website).trim() : undefined,
      useCase: body.use_case ? String(body.use_case).trim().slice(0, 4000) : undefined,
      expectedUsers: Number.isFinite(expected) ? Math.max(0, Math.round(expected)) : undefined,
    });

    void import("@/lib/mail").then((m) => {
      /* A person has to read this, so a person is told — and told which of
         the two things just happened, because an evaluation and an
         application want different attention, even though both now wait on
         somebody at CAPX. */
      void m.sendMail({
        subject: evaluating
          ? `CAPX: ${partner.name} wants to evaluate the API`
          : `CAPX: ${partner.name} applied for partner access`,
        text:
          `${partner.name} (${contactEmail}) ` +
          (evaluating
            ? `asked for a test key to evaluate the market data.\n\n`
            : `has applied to build on CAPX.\n\n`) +
          `Country: ${partner.country}\n` +
          `Website: ${partner.website ?? "—"}\n` +
          `Registration: ${partner.companyReg ?? "—"}\n` +
          `Expected customers: ${partner.expectedUsers ?? "—"}\n` +
          `From: ${ip ?? "unknown"}\n` +
          `Agent: ${userAgent ?? "unknown"}\n\n` +
          `What they want to build:\n${partner.useCase || "—"}\n\n` +
          `They hold no key. Issue a test key or approve them on the partners panel; ` +
          `until then they can read nothing and create nobody.`,
      }).catch(() => {});

      /*
       * To them: an acknowledgement, not a credential.
       *
       * This used to carry a test key, on the reasoning that a test key
       * moves no money. But it creates customers and files their KYC
       * documents, so an unauthenticated form put strangers' images into
       * CAPX's review queue before anyone had read the application. The key
       * now follows a person's decision, and the only thing this mail owes
       * them is to say so plainly rather than leave them waiting on a key
       * that is never coming on its own.
       */
      void m.sendMail({
        to: contactEmail,
        subject: "CAPX: we have your request",
        text:
          `Thanks — ${partner.name} is recorded and a person at CAPX will read it.\n\n` +
          (evaluating
            ? `You asked to evaluate the API. We issue test keys by hand rather than ` +
              `automatically, so there is nothing in this mail to copy. You will get one ` +
              `at this address, usually the same day.\n\n`
            : `Your live key arrives with the approval. If you want to build against the ` +
              `API while you wait, say so in a reply and we will send a test key.\n\n`) +
          `A test key reads every market endpoint and can create customers; it cannot ` +
          `move money. A live key moves real money and only ever leaves on approval.\n\n` +
          `Docs: https://www.capx.broker/partners/docs`,
        replyTo: m.opsEmail,
      }).catch(() => {});
    }).catch(() => {});

    return NextResponse.json({
      ok: true,
      partner: { id: partner.id, name: partner.name, slug: partner.slug, status: partner.status },
      note: "Recorded. Keys are issued by a person, not by this form — "
          + "you will hear at the address you gave.",
    }, { status: 201 });
  } catch (e) {
    return boom(e, "Could not record that application.");
  }
}
