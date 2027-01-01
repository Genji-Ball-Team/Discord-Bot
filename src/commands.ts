// The slash commands, as Discord wants them: one /gr command with everything under it. Discord keeps
// its own copy: the cron sends them when they change (src/register.ts).
//
// Tournaments are made on ranked.genjiball.us, not here.
//
// /gr stats is for everyone. The rest is Staff only: the bot checks for the STAFF_ROLE_ID role
// (src/index.ts) and answers anyone else "Only Staff can use this".

/** A command or option, as Discord's API takes it. */
interface CommandDefinition {
  type?: number;
  name: string;
  description: string;
  required?: boolean;
  autocomplete?: boolean;
  min_value?: number;
  max_value?: number;
  contexts?: number[];
  channel_types?: number[];
  choices?: { name: string; value: string }[];
  options?: CommandDefinition[];
}

const region = (required: boolean, description = "EU or NA"): CommandDefinition => ({
  type: 3,
  name: "region",
  description,
  required,
  choices: [
    { name: "EU", value: "eu" },
    { name: "NA", value: "na" },
  ],
});

/** Every command the bot has: what Discord is sent. */
export const commands: CommandDefinition[] = [
  {
    name: "gr",
    description: "Genji Ball Ranked",
    contexts: [0],
    options: [
      {
        type: 1,
        name: "stats",
        description: "A player's ranked stats from ranked.genjiball.us",
        options: [
          {
            type: 3,
            name: "player",
            description: "Player name",
            required: true,
            autocomplete: true,
          },
          region(false, "EU or NA (the one they're rated in if left out)"),
        ],
      },
      {
        type: 1,
        name: "leaderboard",
        description: "Staff: post a one-off leaderboard (20 a page, up to page 5)",
        options: [
          region(false, "EU or NA (EU if left out)"),
          {
            type: 4,
            name: "page",
            description: "Page 1–5",
            min_value: 1,
            max_value: 5,
            required: false,
          },
        ],
      },
      {
        type: 1,
        name: "results",
        description:
          "Staff: post a finished tourney's results picture in the ranked results channel",
        options: [
          {
            type: 4,
            name: "tourney",
            description: "The tourney's number (ranked.genjiball.us/tourney?id=…)",
            min_value: 1,
            required: true,
          },
        ],
      },
      {
        type: 1,
        name: "link",
        description:
          "Staff: link a member to their ranked.genjiball.us player, for their rank role",
        options: [
          { type: 6, name: "user", description: "The member", required: true },
          {
            type: 3,
            name: "player",
            description: "Their name on ranked.genjiball.us",
            required: true,
            autocomplete: true,
          },
        ],
      },
      {
        type: 1,
        name: "unlink",
        description: "Staff: remove a member's link: back to Unranked",
        options: [{ type: 6, name: "user", description: "The member", required: true }],
      },
      {
        type: 2,
        name: "setup",
        description: "Staff: set up the bot",
        options: [
          {
            type: 1,
            name: "leaderboard",
            description: "Staff: post a leaderboard that keeps itself up to date in a channel",
            options: [
              {
                type: 7,
                name: "channel",
                description: "Where to post it (this channel if left out)",
                required: false,
                channel_types: [0, 5],
              },
            ],
          },
        ],
      },
    ],
  },
];
