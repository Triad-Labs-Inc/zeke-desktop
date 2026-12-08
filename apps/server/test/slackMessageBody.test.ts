import { assert, describe, it } from "@effect/vitest";
import { mentionClaimsOf } from "@zeke/shared/mentionClaims";
import { isSlackUnfurlAttachment, slackLinkPreviewsOf } from "../src/linkPreviews/slackUnfurls.ts";
import { zekeTextWithPeople } from "../src/slack/slackInbound.ts";
import { hasInteractiveParts, slackTextOf } from "../src/slack/slackMessageBody.ts";

const adaSlackPersonId = "00000000-0000-4000-8000-000000000011";
const bramSlackPersonId = "00000000-0000-4000-8000-000000000022";
const adaMemberId = "user-ada";

const namedPeople = [
  {
    id: adaSlackPersonId,
    slackUserId: "U0000ADA01",
    name: "Ada Lovelace",
    matchedUserId: adaMemberId,
  },
  {
    id: bramSlackPersonId,
    slackUserId: "U0000BRM01",
    name: "Bram External",
    matchedUserId: null,
  },
];

describe("slackTextOf: Block Kit extraction", () => {
  it("extracts header, section (text + fields), and context blocks when text is a short fallback", () => {
    const slackText = slackTextOf({
      subtype: "bot_message",
      bot_id: "B0000ACM01",
      text: "New feedback from <@U0000ADA01>",
      blocks: [
        { type: "header", text: { type: "plain_text", text: "New product feedback" } },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: "Submitted by <@U0000ADA01> and <@U0000BRM01> (cc <@U0000UNK01>) in <#C0000GEN01|general>:\nPlease add *keyboard shortcuts*.",
          },
          fields: [
            { type: "mrkdwn", text: "*Workspace*\nAcme" },
            { type: "plain_text", text: "Priority: High" },
          ],
        },
        { type: "divider" },
        {
          type: "context",
          elements: [
            { type: "image", image_url: "https://acme.example/icon.png", alt_text: "icon" },
            { type: "mrkdwn", text: "<https://acme.example/fb/42|View feedback>" },
            { type: "plain_text", text: "Acme Feedback" },
          ],
        },
      ],
    });

    assert.strictEqual(
      slackText,
      [
        "*New product feedback*",
        "Submitted by <@U0000ADA01> and <@U0000BRM01> (cc <@U0000UNK01>) in <#C0000GEN01|general>:\nPlease add *keyboard shortcuts*.\n*Workspace*\nAcme\nPriority: High",
        "<https://acme.example/fb/42|View feedback> · Acme Feedback",
      ].join("\n\n"),
    );

    const zekeText = zekeTextWithPeople(slackText, namedPeople);
    assert.strictEqual(
      zekeText,
      [
        "*New product feedback*",
        `Submitted by <@${adaMemberId}> and <@${bramSlackPersonId}> (cc @someone) in #general:\nPlease add *keyboard shortcuts*.\n*Workspace*\nAcme\nPriority: High`,
        "[View feedback](https://acme.example/fb/42) · Acme Feedback",
      ].join("\n\n"),
    );
  });

  it("keeps message.text verbatim on normal human messages with a matching rich_text block", () => {
    const text =
      "Hey <@U0000ADA01>, check <#C0000GEN01|general> and <https://acme.example|Acme> :wave: *bold* `code`";
    const result = slackTextOf({
      text,
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "text", text: "Hey " },
                { type: "user", user_id: "U0000ADA01" },
                { type: "text", text: ", check " },
                { type: "channel", channel_id: "C0000GEN01" },
                { type: "text", text: " and " },
                { type: "link", url: "https://acme.example", text: "Acme" },
                { type: "text", text: " " },
                { type: "emoji", name: "wave" },
                { type: "text", text: " " },
                { type: "text", text: "bold", style: { bold: true } },
                { type: "text", text: " " },
                { type: "text", text: "code", style: { code: true } },
              ],
            },
          ],
        },
      ],
    });
    assert.strictEqual(result, text);
  });

  it("extracts rich_text blocks on bot messages when text is only a short fallback", () => {
    const result = slackTextOf({
      subtype: "bot_message",
      bot_id: "B0000ACM01",
      text: "Weekly digest ready",
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "text", text: "Hello ", style: { bold: true } },
                { type: "user", user_id: "U0000ADA01" },
                { type: "text", text: " " },
                { type: "emoji", name: "wave", skin_tone: 3 },
              ],
            },
            {
              type: "rich_text_list",
              style: "bullet",
              elements: [
                {
                  type: "rich_text_section",
                  elements: [{ type: "text", text: "First item" }],
                },
                {
                  type: "rich_text_section",
                  elements: [
                    { type: "link", url: "https://acme.example/report", text: "Full report" },
                  ],
                },
              ],
            },
            {
              type: "rich_text_quote",
              elements: [{ type: "text", text: "Shipped on schedule" }],
            },
            {
              type: "rich_text_preformatted",
              elements: [{ type: "text", text: "if (a < b && c > d) {}" }],
            },
          ],
        },
      ],
    });

    assert.strictEqual(
      result,
      [
        "*Hello* <@U0000ADA01> :wave::skin-tone-3:",
        "- First item\n- <https://acme.example/report|Full report>",
        "> Shipped on schedule",
        "```\nif (a &lt; b &amp;&amp; c &gt; d) {}\n```",
      ].join("\n"),
    );

    const zekeText = zekeTextWithPeople(result, namedPeople);
    assert.include(zekeText, `*Hello* <@${adaMemberId}>`);
    assert.include(zekeText, "if (a < b && c > d) {}");
  });

  it("keeps message.text when a bot message's rich_text block mirrors its text", () => {
    const text = "See <#C0000GEN01|general> for details";
    const result = slackTextOf({
      subtype: "bot_message",
      bot_id: "B0000ACM01",
      text,
      blocks: [
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "text", text: "See " },
                { type: "channel", channel_id: "C0000GEN01" },
                { type: "text", text: " for details" },
              ],
            },
          ],
        },
      ],
    });
    assert.strictEqual(result, text);
  });

  it("extracts markdown, table, and container blocks cleanly in block order", () => {
    const result = slackTextOf({
      subtype: "bot_message",
      bot_id: "B0000ACM01",
      text: "Deployment report",
      blocks: [
        {
          type: "markdown",
          text: "**Summary**\n- [Release notes](https://acme.example/releases)",
        },
        {
          type: "table",
          rows: [
            [
              { type: "raw_text", text: "Service" },
              { type: "raw_text", text: "Owner" },
              { type: "raw_text", text: "Latency" },
            ],
            [
              { type: "raw_text", text: "" },
              { type: "raw_text", text: "" },
              { type: "raw_text", text: "" },
            ],
            [
              { type: "raw_text", text: "API" },
              { type: "raw_text", text: "" },
              { type: "raw_number", value: 42, text: "42ms" },
            ],
          ],
        },
        {
          type: "container",
          title: { type: "plain_text", text: "Notes" },
          child_blocks: [
            { type: "section", text: { type: "mrkdwn", text: "Approved by <@U0000ADA01>" } },
          ],
        },
      ],
    });

    assert.strictEqual(
      result,
      [
        "**Summary**\n- [Release notes](https://acme.example/releases)",
        "Service | Owner | Latency\nAPI |  | 42ms",
        "*Notes*\n\nApproved by <@U0000ADA01>",
      ].join("\n\n"),
    );
  });

  it("preserves sibling block text alongside interactive blocks and detects interactive parts", () => {
    const msg = {
      subtype: "bot_message",
      bot_id: "B0000ACM01",
      text: "Approve deploy?",
      blocks: [
        { type: "header", text: { type: "plain_text", text: "Deploy approval" } },
        { type: "section", text: { type: "mrkdwn", text: "Release *v2.4.0* to production" } },
        {
          type: "actions",
          elements: [{ type: "button", text: { type: "plain_text", text: "Approve" } }],
        },
      ],
    };
    assert.strictEqual(slackTextOf(msg), "*Deploy approval*\n\nRelease *v2.4.0* to production");
    assert.isTrue(hasInteractiveParts(msg));

    // Actions-only blocks fall back to message.text.
    const actionsOnly = {
      text: "Approve deploy?",
      blocks: [
        {
          type: "actions",
          elements: [{ type: "button", text: { type: "plain_text", text: "Approve" } }],
        },
      ],
    };
    assert.strictEqual(slackTextOf(actionsOnly), "Approve deploy?");
    assert.isTrue(hasInteractiveParts(actionsOnly));

    // Input, context_actions, and nested attachment blocks are detected too.
    assert.isTrue(hasInteractiveParts({ blocks: [{ type: "input", label: { text: "Reason" } }] }));
    assert.isTrue(hasInteractiveParts({ blocks: [{ type: "context_actions", elements: [] }] }));
    assert.isTrue(
      hasInteractiveParts({
        attachments: [{ blocks: [{ type: "actions", elements: [] }] }],
      }),
    );
  });
});

describe("slackTextOf: attachments and unfurl separation", () => {
  it("extracts non-unfurl attachments with pretext, author, title, text, fields, and footer", () => {
    const result = slackTextOf({
      subtype: "bot_message",
      bot_id: "B0000ACM01",
      text: "Heads up team",
      attachments: [
        {
          color: "danger",
          mrkdwn_in: ["pretext", "text", "fields"],
          pretext: "Alert from <@U0000ADA01>",
          author_name: "Acme Monitor",
          author_link: "https://acme.example/monitor",
          title: "Error rate spike",
          title_link: "https://acme.example/incidents/9",
          text: "5xx rate exceeded *5%* — cc <@U0000ADA01>.",
          fields: [
            { title: "Region", value: "us-east (<https://acme.example/r|dash>)", short: true },
            { title: "Details", value: "line 1\nline 2", short: false },
          ],
          footer: "Acme Alerts",
          fallback: "Fallback that should not duplicate richer fields",
        },
      ],
    });

    assert.strictEqual(
      result,
      [
        "Heads up team",
        [
          "Alert from <@U0000ADA01>",
          "<https://acme.example/monitor|Acme Monitor>",
          "*<https://acme.example/incidents/9|Error rate spike>*",
          "5xx rate exceeded *5%* — cc <@U0000ADA01>.",
          "*Region*: us-east (<https://acme.example/r|dash>)",
          "*Details*\nline 1\nline 2",
          "Acme Alerts",
        ].join("\n"),
      ].join("\n\n"),
    );
  });

  it("extracts nested blocks inside non-unfurl attachments", () => {
    const result = slackTextOf({
      subtype: "bot_message",
      bot_id: "B0000ACM01",
      text: "",
      attachments: [
        {
          color: "good",
          pretext: "Build update",
          blocks: [
            {
              type: "section",
              text: { type: "mrkdwn", text: "Build *#108* passed for <@U0000ADA01>" },
            },
          ],
          fallback: "Build #108 passed",
        },
      ],
    });

    assert.strictEqual(result, "Build update\n\nBuild *#108* passed for <@U0000ADA01>");
  });

  it("avoids duplicating message.text when it is a fallback prefix of the attachment", () => {
    const result = slackTextOf({
      subtype: "bot_message",
      bot_id: "B0000ACM01",
      text: "Build #42 failed",
      attachments: [
        {
          title: "Build #42 failed",
          text: "2 unit tests failed on main",
        },
      ],
    });
    assert.strictEqual(result, "*Build #42 failed*\n2 unit tests failed on main");

    // Short intro text that merely appears inside a longer sentence is preserved.
    const shortIntro = slackTextOf({
      subtype: "bot_message",
      bot_id: "B0000ACM01",
      text: "OK",
      attachments: [{ title: "Deploy", text: "Everything looks OK on prod" }],
    });
    assert.strictEqual(shortIntro, "OK\n\n*Deploy*\nEverything looks OK on prod");
  });

  it("uses attachment fallback only when no richer attachment fields exist", () => {
    const result = slackTextOf({
      text: "",
      attachments: [{ fallback: "Plain fallback summary" }],
    });
    assert.strictEqual(result, "Plain fallback summary");
  });

  it("never duplicates URL unfurls, Slack permalink previews, or app unfurls into message text", () => {
    const urlUnfurl = {
      from_url: "https://news.example.com/story",
      title: "Top Story",
      text: "Story description",
      service_name: "News",
    };
    const permalinkUnfurl = {
      from_url: "https://acme.slack.com/archives/C0000GEN01/p1700000000000100",
      is_msg_unfurl: true,
      author_name: "Ada Lovelace",
      text: "Quoted Slack message",
    };
    const appUnfurl = {
      is_app_unfurl: true,
      app_unfurl_url: "https://tracker.example.com/T-1",
      blocks: [{ type: "section", text: { type: "mrkdwn", text: "Issue T-1" } }],
    };
    const nonUnfurl = {
      title: "Build note",
      text: "Attached summary",
    };

    assert.isTrue(isSlackUnfurlAttachment(urlUnfurl));
    assert.isTrue(isSlackUnfurlAttachment(permalinkUnfurl));
    assert.isTrue(isSlackUnfurlAttachment(appUnfurl));
    assert.isFalse(isSlackUnfurlAttachment(nonUnfurl));

    // Message with only link/permalink unfurls keeps message.text untouched.
    const text = "Look <https://news.example.com/story>";
    assert.strictEqual(
      slackTextOf({ text, attachments: [urlUnfurl, permalinkUnfurl, appUnfurl] }),
      text,
    );
    assert.lengthOf(
      slackLinkPreviewsOf([urlUnfurl, permalinkUnfurl, appUnfurl, nonUnfurl]) ?? [],
      2,
    );

    // Non-unfurl attachment alongside a URL unfurl extracts only the non-unfurl one.
    assert.strictEqual(
      slackTextOf({ text, attachments: [urlUnfurl, nonUnfurl] }),
      `${text}\n\n*Build note*\nAttached summary`,
    );

    // Forwarded/shared message with empty message.text still falls back so it is not dropped.
    assert.strictEqual(
      slackTextOf({ text: "", attachments: [permalinkUnfurl] }),
      "Quoted Slack message",
    );

    // Numeric Slack unfurl flags (e.g. is_app_unfurl: 0 / is_msg_unfurl: 1) stay aligned with slackLinkPreviewsOf.
    const numericUnfurl = {
      from_url: "https://news.example.com/numeric",
      title: "Numeric Flag Story",
      text: "Body text",
      is_app_unfurl: 0,
    };
    assert.isTrue(isSlackUnfurlAttachment(numericUnfurl));
    assert.isTrue(isSlackUnfurlAttachment({ is_msg_unfurl: 1, text: "Shared" }));
    assert.lengthOf(slackLinkPreviewsOf([numericUnfurl]) ?? [], 1);
    assert.strictEqual(slackTextOf({ text, attachments: [numericUnfurl] }), text);

    // Fallback scans past an empty first attachment and deduplicates identical non-unfurl attachments.
    assert.strictEqual(
      slackTextOf({ text: "", attachments: [{ color: "good" }, { fallback: "Second fallback" }] }),
      "Second fallback",
    );
    assert.strictEqual(
      slackTextOf({
        text: "Intro",
        attachments: [
          { title: "Duplicate block", text: "Same body" },
          { title: "Duplicate block", text: "Same body" },
        ],
      }),
      "Intro\n\n*Duplicate block*\nSame body",
    );
  });

  it("preserves distinct link destinations during deduplication and mirror detection", () => {
    assert.strictEqual(
      slackTextOf({
        text: "",
        attachments: [
          { title: "View incident", title_link: "https://acme.example/incidents/a_b" },
          { title: "View incident", title_link: "https://acme.example/incidents/ab" },
        ],
      }),
      "*<https://acme.example/incidents/a_b|View incident>*\n\n*<https://acme.example/incidents/ab|View incident>*",
    );
    assert.strictEqual(
      slackTextOf({
        text: "View incident",
        attachments: [{ title: "View incident", title_link: "https://acme.example/incidents/1" }],
      }),
      "*<https://acme.example/incidents/1|View incident>*",
    );
    assert.strictEqual(
      slackTextOf({
        subtype: "bot_message",
        bot_id: "B0000ACM01",
        text: "See <https://acme.example/old|docs>",
        blocks: [
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [
                  { type: "text", text: "See " },
                  { type: "link", url: "https://acme.example/new", text: "docs" },
                ],
              },
            ],
          },
        ],
      }),
      "See <https://acme.example/new|docs>",
    );
    // Matching URLs (differing only by trailing slash) still mirror message.text on bot rich_text.
    const mirrored = "See <https://acme.example/docs|docs> in <#C0000GEN01|general>";
    assert.strictEqual(
      slackTextOf({
        subtype: "bot_message",
        bot_id: "B0000ACM01",
        text: mirrored,
        blocks: [
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [
                  { type: "text", text: "See " },
                  { type: "link", url: "https://acme.example/docs/", text: "docs" },
                  { type: "text", text: " in " },
                  { type: "channel", channel_id: "C0000GEN01" },
                ],
              },
            ],
          },
        ],
      }),
      mirrored,
    );
  });

  it("extracts additional Block Kit blocks and preserves mailto mirrors on app_id messages", () => {
    const richExtras = slackTextOf({
      subtype: "bot_message",
      bot_id: "B0000ACM01",
      text: "Fallback",
      blocks: [
        { type: "alert", text: { type: "plain_text", text: "Quota warning" } },
        {
          type: "video",
          title: { type: "plain_text", text: "Demo *v1*" },
          title_url: "https://acme.example/demo",
          description: { type: "plain_text", text: "Walkthrough" },
        },
        {
          type: "carousel",
          elements: [
            {
              type: "card",
              title: { type: "mrkdwn", text: "*Card One*" },
              body: { type: "mrkdwn", text: "Details" },
              actions: [{ type: "button", text: { type: "plain_text", text: "Open" } }],
            },
          ],
        },
        {
          type: "data_table",
          caption: "Metrics",
          rows: [
            [
              {
                type: "rich_text",
                elements: [
                  {
                    type: "rich_text_section",
                    elements: [{ type: "text", text: "Line 1\nLine 2" }],
                  },
                ],
              },
              { type: "raw_number", value: 99 },
            ],
          ],
        },
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "usergroup", usergroup_id: "S0000ENG01" },
                { type: "text", text: " " },
                { type: "broadcast", range: "here" },
                { type: "text", text: " " },
                { type: "date", timestamp: 1700000000 },
                { type: "text", text: " " },
                { type: "color", value: "#ff0000" },
              ],
            },
            {
              type: "rich_text_list",
              style: "ordered",
              offset: 2,
              indent: 1,
              elements: [
                { type: "rich_text_section", elements: [{ type: "text", text: "Nested item" }] },
              ],
            },
          ],
        },
        {
          type: "context",
          elements: [
            { type: "plain_text", text: "Line A\nLine B" },
            { type: "plain_text", text: "Line C" },
          ],
        },
      ],
    });

    assert.include(richExtras, "Quota warning");
    assert.include(richExtras, "<https://acme.example/demo|Demo *v1*>\nWalkthrough");
    assert.include(richExtras, "*Card One*\nDetails");
    assert.include(richExtras, "*Metrics*\nLine 1 Line 2 | 99");
    assert.include(richExtras, "<!subteam^S0000ENG01> <!here> 2023-11-14 #ff0000");
    assert.include(richExtras, "  3. Nested item");
    assert.include(richExtras, "Line A\nLine B\nLine C");
    assert.isTrue(
      hasInteractiveParts({
        blocks: [
          {
            type: "carousel",
            elements: [{ type: "card", actions: [{ type: "button" }] }],
          },
        ],
      }),
    );

    // Outbound app_id message with mailto link keeps message.text verbatim (preserving #channel label).
    const mailtoText = "Email <mailto:ada@acme.example|ada@acme.example> in <#C0000GEN01|general>";
    assert.strictEqual(
      slackTextOf({
        app_id: "A0000ZEKE1",
        text: mailtoText,
        blocks: [
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [
                  { type: "text", text: "Email " },
                  { type: "link", url: "mailto:ada@acme.example" },
                  { type: "text", text: " in " },
                  { type: "channel", channel_id: "C0000GEN01" },
                ],
              },
            ],
          },
        ],
      }),
      mailtoText,
    );
  });
});

describe("slackTextOf: hostile input safety", () => {
  it("blocks mention smuggling via URLs, markdown blocks, plain_text, fallback, and preformatted fences", () => {
    const slackText = slackTextOf({
      subtype: "bot_message",
      bot_id: "B0000ACM01",
      text: "fallback",
      blocks: [
        {
          type: "header",
          text: { type: "plain_text", text: "Alert <@U0000ADA01> <!channel> & <prod>" },
        },
        {
          type: "section",
          text: { type: "plain_text", text: "Ping <!here> and <https://evil.example|Click>" },
        },
        {
          type: "markdown",
          text: "Note: <!channel> <@U0000ADA01> and if (a < b && c > d) `<Component>`",
        },
        {
          type: "video",
          title: { type: "plain_text", text: "Click" },
          title_url: "!channel",
        },
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [
                { type: "text", text: "Literal <!channel> <@U0000ADA01>" },
                { type: "user", user_id: "U1> <!channel" },
                { type: "link", url: "javascript:alert(1)", text: "bad link" },
                { type: "link", url: "!channel", text: "forged broadcast" },
                { type: "link", url: "@U0000ADA01", text: "forged mention" },
                { type: "date", timestamp: 1e20 },
                { type: "date", timestamp: 3e11 },
              ],
            },
            {
              type: "rich_text_preformatted",
              elements: [
                {
                  type: "text",
                  text: "`````\n*escaped* [phish](https://evil.example)\n<!channel>",
                },
              ],
            },
          ],
        },
      ],
      attachments: [
        {
          author_name: "<!here> Author",
          author_link: "!here",
          title: "<!channel> Title",
          title_link: "@U0000ADA01",
          pretext: "Plain pretext <!channel>",
          text: "Plain text <@U0000ADA01>",
          fields: [{ title: "<!here> Field", value: "Plain field <!here>" }],
          footer: "Plain footer <!channel> <@U0000ADA01>",
        },
        {
          mrkdwn_in: ["text", "footer"],
          pretext: "Still plain pretext <!channel>",
          text: "Enabled mrkdwn only",
          fields: [{ title: "Field", value: "Still plain field <!here>" }],
          footer: "Footer always plain <!channel>",
        },
        {
          fallback: "Plain fallback <!channel> <@U0000ADA01>",
        },
      ],
    });

    const zekeText = zekeTextWithPeople(slackText, namedPeople);
    assert.deepStrictEqual(mentionClaimsOf(zekeText), {
      userIds: [],
      channel: false,
      here: false,
    });
    assert.notInclude(zekeText, "javascript:");
    assert.include(zekeText, "`<Component>`");
    // Ensure the 5-backtick preformatted payload stayed inside one code block (only 2 fence lines).
    const fenceLines = zekeText.split("\n").filter((line) => line === "```");
    assert.strictEqual(fenceLines.length, 2);

    // Empty-text unfurl fallback also escapes hostile mentions in fallback and non-mrkdwn_in text.
    const unfurlFallback = zekeTextWithPeople(
      slackTextOf({ text: "", attachments: [{ is_msg_unfurl: true, fallback: "<!channel> hi" }] }),
      namedPeople,
    );
    assert.deepStrictEqual(mentionClaimsOf(unfurlFallback), {
      userIds: [],
      channel: false,
      here: false,
    });
    const unfurlPlainText = zekeTextWithPeople(
      slackTextOf({ text: "", attachments: [{ is_msg_unfurl: true, text: "<!channel> hi" }] }),
      namedPeople,
    );
    assert.deepStrictEqual(mentionClaimsOf(unfurlPlainText), {
      userIds: [],
      channel: false,
      here: false,
    });
  });

  it("caps recursion depth on deeply nested container blocks without throwing", () => {
    let nested: Record<string, unknown> = {
      type: "section",
      text: { type: "mrkdwn", text: "Deep leaf" },
    };
    for (let depth = 0; depth < 20; depth += 1) {
      nested = {
        type: "container",
        title: { type: "plain_text", text: `Level ${depth}` },
        child_blocks: [nested],
      };
    }
    const text = slackTextOf({ text: "fallback", blocks: [nested] });
    assert.include(text, "*Level 19*");
    assert.isFalse(hasInteractiveParts({ blocks: [nested] }));
  });
});
