import airtable from "../assets/app-marks/airtable.svg";
import asana from "../assets/app-marks/asana.svg";
import atlassian from "../assets/app-marks/atlassian.svg";
import atlassianDark from "../assets/app-marks/atlassian-dark.svg";
import attio from "../assets/app-marks/attio.svg";
import attioDark from "../assets/app-marks/attio-dark.svg";
import canva from "../assets/app-marks/canva.svg";
import clickup from "../assets/app-marks/clickup.svg";
import cloudflare from "../assets/app-marks/cloudflare.svg";
import exa from "../assets/app-marks/exa.svg";
import exaDark from "../assets/app-marks/exa-dark.svg";
import figma from "../assets/app-marks/figma.svg";
import figmaDark from "../assets/app-marks/figma-dark.svg";
import fireflies from "../assets/app-marks/fireflies.svg";
import granola from "../assets/app-marks/granola.svg";
import granolaDark from "../assets/app-marks/granola-dark.svg";
import hubspot from "../assets/app-marks/hubspot.svg";
import intercom from "../assets/app-marks/intercom.svg";
import intercomDark from "../assets/app-marks/intercom-dark.svg";
import linear from "../assets/app-marks/linear.svg";
import linearDark from "../assets/app-marks/linear-dark.svg";
import miro from "../assets/app-marks/miro.svg";
import monday from "../assets/app-marks/monday.svg";
import neon from "../assets/app-marks/neon.svg";
import neonDark from "../assets/app-marks/neon-dark.svg";
import notion from "../assets/app-marks/notion.svg";
import paper from "../assets/app-marks/paper.svg";
import paperDark from "../assets/app-marks/paper-dark.svg";
import posthog from "../assets/app-marks/posthog.svg";
import posthogDark from "../assets/app-marks/posthog-dark.svg";
import sentry from "../assets/app-marks/sentry.svg";
import sentryDark from "../assets/app-marks/sentry-dark.svg";
import stripe from "../assets/app-marks/stripe.svg";
import supabase from "../assets/app-marks/supabase.svg";
import vercel from "../assets/app-marks/vercel.svg";
import vercelDark from "../assets/app-marks/vercel-dark.svg";

/**
 * The logos of the apps Zeke lists, used only to say which app a row is about.
 *
 * Each is its maker's own drawing, in its maker's colors, and must stay as it
 * is. Show them with `<img>`: some have styles and ids that would clash in one
 * page. Airtable's turns white by itself in dark. A maker that allows its colors
 * only on light (PostHog), or only on pure white or black (Figma), has its one-color
 * logo in dark. Asana's, HubSpot's and Miro's are cut from the logos on their
 * home pages, since they offer no file.
 */
export interface ConnectionMarkFiles {
  readonly file: string;
  /** For dark, where the maker has another. */
  readonly darkFile?: string;
  /** The file has the empty space its maker wants around it, so it fills the tile. */
  readonly hasOwnSpace?: true;
}

export const connectionMarks: Readonly<Record<string, ConnectionMarkFiles>> = {
  airtable: { file: airtable },
  asana: { file: asana },
  atlassian: { file: atlassian, darkFile: atlassianDark },
  attio: { file: attio, darkFile: attioDark },
  canva: { file: canva },
  clickup: { file: clickup },
  cloudflare: { file: cloudflare },
  exa: { file: exa, darkFile: exaDark },
  figma: { file: figma, darkFile: figmaDark, hasOwnSpace: true },
  fireflies: { file: fireflies },
  granola: { file: granola, darkFile: granolaDark },
  hubspot: { file: hubspot },
  intercom: { file: intercom, darkFile: intercomDark },
  linear: { file: linear, darkFile: linearDark },
  miro: { file: miro },
  monday: { file: monday },
  neon: { file: neon, darkFile: neonDark },
  notion: { file: notion },
  paper: { file: paper, darkFile: paperDark },
  posthog: { file: posthog, darkFile: posthogDark },
  sentry: { file: sentry, darkFile: sentryDark },
  stripe: { file: stripe },
  supabase: { file: supabase },
  vercel: { file: vercel, darkFile: vercelDark },
};
