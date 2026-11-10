// Branded HTML email templates (server-only).
//
// Better Auth hands us the link/code; these builders turn it into a polished
// branded email. Each builder returns { subject, html, text }: the HTML is
// rendered from react-email components (inline styles + table layout, the only
// thing email clients render reliably), and `text` is the hand-written
// plain-text fallback kept verbatim alongside the JSX so the carefully-tuned
// expiry copy can't drift.
//
// Hard rules (graceful degradation + security — see the test for assertions):
//   - NO images, remote fonts, JS, or tracking pixels. The brand is styled TEXT.
//     Emails must read correctly with images blocked and CSS stripped.
//   - The action link is ALWAYS reachable: a styled <Button> AND the literal URL
//     as a copy-pasteable <Link> below it. If button styling is stripped, the
//     raw URL still works.
//   - The only dynamic value is Better Auth's `url` (trusted). React escapes JSX
//     text + attributes; NEVER use dangerouslySetInnerHTML.

import {
  Body,
  Button,
  Container,
  Head,
  Heading,
  Hr,
  Html,
  Link,
  Preview,
  Section,
  Text,
} from "@react-email/components";
import { render } from "@react-email/render";

import { siteConfig } from "~/lib/site-config";

// Brand tokens — mirrored from app/tailwind.css as literal hex (email clients
// can't resolve CSS variables).
const COLOR = {
  teal: "#2f93a3",
  ink: "#26313a",
  pageBg: "#f3f7f8",
  card: "#ffffff",
  border: "#e4ecef",
  muted: "#6a7681",
} as const;

const FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

const styles = {
  body: {
    backgroundColor: COLOR.pageBg,
    color: COLOR.ink,
    fontFamily: FONT_STACK,
    margin: 0,
    padding: "24px 0",
  },
  container: {
    backgroundColor: COLOR.card,
    border: `1px solid ${COLOR.border}`,
    borderRadius: "12px",
    margin: "0 auto",
    maxWidth: "600px",
    padding: "32px",
    width: "100%",
  },
  wordmark: {
    color: COLOR.teal,
    fontSize: "22px",
    fontWeight: 700,
    letterSpacing: "-0.01em",
    margin: "0 0 24px",
  },
  heading: {
    color: COLOR.ink,
    fontSize: "20px",
    fontWeight: 600,
    margin: "0 0 16px",
  },
  text: {
    color: COLOR.ink,
    fontSize: "15px",
    lineHeight: "24px",
    margin: "0 0 16px",
  },
  button: {
    backgroundColor: COLOR.teal,
    borderRadius: "8px",
    color: "#ffffff",
    display: "inline-block",
    fontSize: "15px",
    fontWeight: 600,
    padding: "12px 24px",
    textDecoration: "none",
  },
  fallbackText: {
    color: COLOR.muted,
    fontSize: "13px",
    lineHeight: "20px",
    margin: "8px 0 0",
  },
  // Long URLs must wrap rather than overflow the card.
  fallbackLink: {
    color: COLOR.teal,
    fontSize: "13px",
    wordBreak: "break-all" as const,
  },
  hr: {
    border: "none",
    borderTop: `1px solid ${COLOR.border}`,
    margin: "24px 0 16px",
  },
  footer: {
    color: COLOR.muted,
    fontSize: "12px",
    lineHeight: "18px",
    margin: 0,
  },
};

// Shared shell. `preview` is the inbox preheader — keep secrets (tokens/codes)
// OUT of it so they don't leak into notification/lock-screen previews.
function EmailLayout({
  preview,
  heading,
  children,
  brand = siteConfig.name,
  footer = "If you didn\u2019t request this email, you can safely ignore it.",
}: {
  preview: string;
  heading: string;
  children: React.ReactNode;
  /** Wordmark: the app by default; the demo merchant for subscriber-facing mail. */
  brand?: string;
  footer?: string;
}) {
  return (
    <Html lang="en">
      <Head>
        {/* Tell clients we support both schemes so dark-mode auto-inversion
            doesn't wreck contrast on our explicit colors. */}
        <meta name="color-scheme" content="light dark" />
        <meta name="supported-color-schemes" content="light dark" />
      </Head>
      <Preview>{preview}</Preview>
      <Body style={styles.body}>
        <Container style={styles.container}>
          <Text style={styles.wordmark}>{brand}</Text>
          <Heading style={styles.heading}>{heading}</Heading>
          {children}
          <Hr style={styles.hr} />
          <Text style={styles.footer}>{footer}</Text>
        </Container>
      </Body>
    </Html>
  );
}

// The action button PLUS the visible raw-URL fallback, bundled so they can never
// diverge. The <Link> text IS the URL, so it stays usable even if styling/href
// is stripped.
function ActionBlock({ url, label }: { url: string; label: string }) {
  return (
    <Section>
      <Button href={url} style={styles.button}>
        {label}
      </Button>
      <Text style={styles.fallbackText}>
        Button not working? Copy and paste this link into your browser:
        <br />
        <Link href={url} style={styles.fallbackLink}>
          {url}
        </Link>
      </Text>
    </Section>
  );
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export async function resetPasswordEmail({ url }: { url: string }): Promise<RenderedEmail> {
  const html = await render(
    <EmailLayout preview={`Reset your ${siteConfig.name} password`} heading="Reset your password">
      <Text style={styles.text}>
        We received a request to reset your password. Click the button below to choose a new one.
        This link expires in 1 hour.
      </Text>
      <ActionBlock url={url} label="Reset password" />
    </EmailLayout>,
  );
  return {
    subject: "Reset your password",
    html,
    text: `Reset your password using this link: ${url}. This link expires in 1 hour.`,
  };
}

export async function verifyEmail({ url }: { url: string }): Promise<RenderedEmail> {
  const html = await render(
    <EmailLayout preview={`Verify your ${siteConfig.name} email`} heading="Verify your email">
      <Text style={styles.text}>
        Confirm your email address to finish setting up your account. Click the button below. This
        link expires in 1 hour.
      </Text>
      <ActionBlock url={url} label="Verify email" />
    </EmailLayout>,
  );
  return {
    subject: "Verify your email",
    html,
    text: `Verify your email using this link: ${url}. This link expires in 1 hour.`,
  };
}

export async function changeEmailEmail({ url }: { url: string }): Promise<RenderedEmail> {
  const html = await render(
    <EmailLayout
      preview={`Approve your ${siteConfig.name} email change`}
      heading="Approve your email change"
    >
      <Text style={styles.text}>
        We received a request to change the email address on your account. Click the button below to
        approve it. If you didn&rsquo;t make this request, do not click the link.
      </Text>
      <ActionBlock url={url} label="Approve email change" />
    </EmailLayout>,
  );
  return {
    subject: "Approve your email change",
    html,
    text: `Approve changing your account email using this link: ${url}`,
  };
}

// --- Subscriber-facing mail for the retention agent (merchant-branded) ----------

/** Failed payment: what happened, that nothing is lost, and the way into the recovery chat. */
export async function recoveryEmail({
  merchant,
  name,
  url,
}: {
  merchant: string;
  name: string | null;
  url: string;
}): Promise<RenderedEmail> {
  const hi = name ? `Hi ${name},` : "Hi,";
  const html = await render(
    <EmailLayout
      brand={merchant}
      preview={`Your ${merchant} payment didn\u2019t go through`}
      heading="Your payment didn\u2019t go through"
      footer="You received this because a payment on your subscription failed. No further emails will follow."
    >
      <Text style={styles.text}>{hi}</Text>
      <Text style={styles.text}>
        PayPal couldn&rsquo;t process your latest {merchant} payment. Nothing is lost yet: PayPal
        retries automatically, and you can update your payment method in your PayPal account.
      </Text>
      <Text style={styles.text}>
        If the timing is bad, our assistant can pause things or find a cheaper option. One click, no
        forms.
      </Text>
      <ActionBlock url={url} label="Sort it out" />
    </EmailLayout>,
  );
  return {
    subject: `Your ${merchant} payment didn\u2019t go through`,
    html,
    text: `${hi}\n\nPayPal couldn\u2019t process your latest ${merchant} payment. Nothing is lost yet: PayPal retries automatically, and you can update your payment method in your PayPal account.\n\nIf the timing is bad, our assistant can pause things or find a cheaper option: ${url}\n\n\u2014 ${merchant}`,
  };
}

/** The one win-back email a subscriber opted into when they left. */
export async function winbackEmail({
  merchant,
  name,
  kind,
  offer,
  note = null,
  url,
}: {
  merchant: string;
  name: string | null;
  kind: "price_check_in" | "feature_update" | "annual_check_in";
  /** Human sentence for the rejoin offer, or null for a plain check-in. */
  offer: string | null;
  /** Merchant's own line for a what's-new send, e.g. "Decaf is here." */
  note?: string | null;
  url: string;
}): Promise<RenderedEmail> {
  const hi = name ? `Hi ${name},` : "Hi,";
  const copy = {
    price_check_in: {
      subject: `A better price to come back to ${merchant}`,
      heading: "About that price",
      body: `When you left ${merchant} you said the price was the problem, and you asked us to check back once. This is that one check-in.`,
    },
    feature_update: {
      subject: `What\u2019s new at ${merchant} since you left`,
      heading: "What\u2019s new",
      body: `You asked for one note about what\u2019s new at ${merchant}. Here it is: have a look at the current plans and what they include.`,
    },
    annual_check_in: {
      subject: `It\u2019s been a while \u2014 a small welcome back from ${merchant}`,
      heading: "Hello again",
      body: `It\u2019s been about a year since you left ${merchant}, and you asked us to say hello once. Hello.`,
    },
  }[kind];
  const html = await render(
    <EmailLayout
      brand={merchant}
      preview={copy.subject}
      heading={copy.heading}
      footer="This is the only reminder you asked for; we won\u2019t send another."
    >
      <Text style={styles.text}>{hi}</Text>
      <Text style={styles.text}>{copy.body}</Text>
      {note && <Text style={styles.text}>{note}</Text>}
      {offer && <Text style={styles.text}>{offer}</Text>}
      <ActionBlock url={url} label="See the plans" />
    </EmailLayout>,
  );
  return {
    subject: copy.subject,
    html,
    text: `${hi}\n\n${copy.body}${note ? `\n\n${note}` : ""}${offer ? `\n\n${offer}` : ""}\n\nPlans: ${url}\n\nThis is the only reminder you asked for; we won\u2019t send another.\n\n\u2014 ${merchant}`,
  };
}
