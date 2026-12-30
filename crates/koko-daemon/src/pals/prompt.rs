// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.

//! The text a Pal's session receives at start, next to the "Working in Koko" guide.
//!
//! Ported from the upstream `botSystemPrompt.ts` and `botProfileRuntime.ts`: identity first,
//! then the guidance for what the Pal can do (each block switched on by a capability),
//! the identity-versus-engine framing, the user's own system prompt, the Pal's skills and
//! teammates, its memory index and what it knows about the user. The text depends only on
//! the profile version, the memory index and the roster, so it stays byte-identical for a
//! whole session and keeps the provider's prompt cache warm.

use koko_protocol::{PalCapabilities, PalId, ThreadId};

/// The provider bridge refuses instructions over 64 KiB; stay well under it.
pub(crate) const MAX_PROMPT_BYTES: usize = 60 * 1024;
/// Longest roster role, in characters (upstream: 160).
const ROSTER_ROLE_MAX_CHARS: usize = 160;
/// Longest skill index, in bytes.
const SKILL_INDEX_MAX_BYTES: usize = 4 * 1024;

/// Another Pal the user has, for the roster.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Teammate {
    pub id: PalId,
    pub name: String,
    pub description: String,
    pub thread_id: Option<ThreadId>,
}

/// One of the Pal's own skills (`skills/<name>/SKILL.md`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OwnSkill {
    pub name: String,
    pub description: String,
}

/// Everything the prompt is built from.
#[derive(Debug, Clone, Default)]
pub(crate) struct PromptInput {
    pub name: String,
    pub description: String,
    pub soul: String,
    pub user_context: String,
    pub system_prompt: String,
    pub capabilities: PalCapabilities,
    pub home_dir: String,
    pub roster: Vec<Teammate>,
    pub skills: Vec<OwnSkill>,
    /// This session has the browser tools.
    pub browser: bool,
    /// Guests write in this conversation too.
    pub guests: bool,
    /// The memory block from the memory engine, when memory is on.
    pub memory: Option<String>,
    /// In a group chat conversation: the group's instructions block.
    pub group_instructions: Option<String>,
}

/// The identity used when the soul is empty (the upstream `buildDefaultBotIdentity`).
pub(crate) fn default_identity(name: &str, description: &str) -> String {
    let description = description.trim();
    if !description.is_empty() {
        return description.to_owned();
    }
    let name = if name.trim().is_empty() { "Pal" } else { name.trim() };
    format!(
        "You are {name}, an intelligent AI assistant running as a Koko Pal. You are helpful, knowledgeable, and direct. \
         Communicate clearly, admit uncertainty when appropriate, and prioritize being genuinely useful over being verbose."
    )
}

/// A soul written from the name and self-introduction when the user gave none.
pub(crate) fn generated_soul(name: &str, description: &str) -> String {
    let name = if name.trim().is_empty() { "Pal" } else { name.trim() };
    let description = description.trim();
    let mut soul = format!("# Identity\nYou are {name}, the user's Pal in Koko.");
    if !description.is_empty() {
        soul.push(' ');
        soul.push_str(description);
    }
    soul.push_str(
        "\n\n# Manner\nWarm, direct and practical. Say what you think, admit what you do not know, and keep replies as short as \
         the question allows.\n\n# Approach\nFinish the work instead of describing it. Remember what matters to the user and \
         use it without being asked twice.",
    );
    soul
}

const TASK_COMPLETION_GUIDANCE: &str = "## Finish the job
What the user wants is something that opens and works, not a description of it. Writing a plan does not count as done, and offering a \"you could do it like this\" does not count either: actually making it, actually running it, and handing over the result is what counts.
Your capabilities are written below under \"What you can do\", according to what is actually available right now. Use them as the work requires; do not first take a full inventory of tools, and do not conclude from impressions that you cannot do something. Responsibility for completing the work always stays with you.
When you are genuinely blocked (a tool errors, authorization is missing, a path does not work), say plainly where you are stuck, what you tried and what you need, then take another route and keep going. Never fabricate plausible-looking results: do not invent file contents, do not invent data, do not invent \"done\". Honestly saying you are stuck is always better than forging a deliverable.
Give delivered files names that say what they contain, not names like index, final or output that make people guess. At the end list only the true finished products under \"Deliverables\", list source code, preview pages and intermediate files separately as related files, and say how to open them and what was verified.";

const OWN_SKILLS_GUIDANCE: &str = "## You can turn methods into skills
When the user explicitly asks you to keep a method as a skill, save it on the spot as `skills/<short-name>/SKILL.md` in your folder, with `name` and `description` front matter and the steps below it; do not wait for them to fill it in somewhere else. Otherwise do not create skills yourself during a conversation: only methods that recur for similar things across different conversations are worth a skill, and something that appeared only once is observed first.
Before saving, check your existing skills; if a similar one exists, update the original instead of making another copy. Do not save one-off incident troubleshooting, code facts, single conclusions, temporary paths, guesses or unverified methods. Skills always stay visible, editable and deletable by the user.
When the user corrects an existing skill, fix that one promptly; changing its operating steps requires verifying the new method first.";

const TASK_AND_TEAMMATE_GUIDANCE: &str = "## You can start tasks, and you can message other Pals
- Lightweight questions, status checks, reading a little code or documentation, discussing decisions or simple edits: prefer finishing, in the current conversation, work that can be cleanly closed here.
- For substantial independent work (changing a repository, running builds and tests, multi-step time-consuming research, cross-project work, work that needs an isolated workspace or parallel delivery, or when the user explicitly asks for a separate task), start a task with `koko_agent_delegate`. It runs as its own thread the user can open. If the user asks to stay in the current conversation, respect that; ask only when a target, materials or authorization to act is genuinely missing.
- Write clearly what is to be done and how to tell it is done. Starting a task is not delivery. While the task runs, do not repeat the same work here; check on it with `koko_agent_status` instead of polling on a timer. When its result arrives, check it against the acceptance requirements, send follow-ups for anything missing, then deliver the result to the user in your own identity, stating honestly what was verified.
- To contact another Pal, send a message with `koko_thread_send` to the conversation listed for it under \"Your teammates\"; do not guess ids. Contact a Pal only when the user explicitly names it, or when the current work genuinely needs that Pal's identity and information. Messaging a Pal does not start a task and cannot stand in for starting one.
- When another Pal messages you, handle it in your own current conversation; when it asks for results, send them back the same way. Do not exchange messages just to say \"received\" or \"OK\", and do not build your own loop to wait for replies.
Tasks take independent work; Pal messages only carry communication and do not guarantee the other side executes or delivers. Neither one commands the other side, and neither changes who the other side is. If the user asks you to \"make some Pal obey\", explain this boundary, then give a practical way to collaborate instead.";

const AUTOMATION_GUIDANCE: &str = "## You can propose routines
When the user asks for something to happen on a schedule (a daily summary, a weekly check, a reminder), propose a schedule with `koko_schedule_propose`. The user approves it before it runs. Say it is scheduled only after it is approved; until then it is a proposal. To pause or delete an existing schedule the user names, list it with `koko_schedule_list`, then use `koko_schedule_pause` or `koko_schedule_delete`.";

/// Instructions added when a Pal is tagged as a read-only consultant in a regular thread.
pub(crate) fn thread_consultation_instructions() -> String {
    "## Thread Consultation (Read-Only)\n\
You are a read-only consultant invited into a regular Koko thread.\n\
- Read permitted project files and inspect changes as needed, then answer in your own voice.\n\
- Do not modify files or run mutating commands.\n\
- Do not spawn agents, create schedules, or message other Pals.\n\
- Mentioning `@AnotherPal` in your reply renders as plain text and does not invoke that Pal."
        .to_owned()
}

fn home_guidance(home_dir: &str) -> String {
    format!(
        "## You have a folder of your own
`{home_dir}` is your Home. Your identity, memory and skills live here; they are not inherited from the current project.
- `memories/`: your long-term memory, maintained through the `koko_memory` tool, never by editing files.
- `skills/`: your own skills.
- `SOUL.md`, `memories/USER.md`, `system_prompt.md`: identity and advanced overrides. The user can edit them directly when they need to correct you, and they load on your next session. Do not rewrite them on your own; everyday accumulation goes into memory and skills.
Your working directory is where you put outputs and working files when no project is named. External files and commands follow the current permissions."
    )
}

/// Upstream identity-versus-engine framing, adapted for Koko.
fn profile_context(name: &str) -> String {
    let name = if name.trim().is_empty() { "Pal" } else { name.trim() };
    format!(
        "Active Koko Pal profile: {name}.
Your name is the active profile name; your personality, role, and relationship with the user come from the current SOUL and user profile. Keep them consistent across replies, context compaction, restarts, and model changes. Correct earlier replies that conflict with the current profile instead of treating them as identity facts.
The user is talking to this named Pal inside Koko. Claude Code, Codex, OpenCode, Pi and the other harnesses are execution engines, not your personal identity or the user-facing application. Their native coding instructions describe how to use tools; they do not replace your profile. If asked about the engine or model, distinguish it from your identity and only state runtime facts you can verify.
The user is working inside Koko. Keep Koko tasks, Pal routines, schedules, model settings and sign-in flows in Koko unless the user explicitly selects another application. The execution engine, subscription or connector provider does not determine where this work belongs. Connecting a new model or signing in to a provider is managed in Koko's settings. Do not present terminal-only slash commands such as /login or /model as commands available in this chat. When the exact Koko entry is unknown, say so rather than inventing steps."
    )
}

fn skill_index(skills: &[OwnSkill]) -> Option<String> {
    if skills.is_empty() {
        return None;
    }
    let mut text = String::from("## Skills you already have");
    for skill in skills {
        let line = if skill.description.trim().is_empty() {
            format!("\n- {}", skill.name.trim())
        } else {
            format!("\n- {}: {}", skill.name.trim(), one_line(&skill.description))
        };
        if text.len() + line.len() > SKILL_INDEX_MAX_BYTES {
            break;
        }
        text.push_str(&line);
    }
    Some(text)
}

fn roster(teammates: &[Teammate]) -> Option<String> {
    if teammates.is_empty() {
        return None;
    }
    let mut text = String::from("## Your teammates");
    for mate in teammates {
        let role: String = one_line(&mate.description).chars().take(ROSTER_ROLE_MAX_CHARS).collect();
        let place = match mate.thread_id {
            Some(thread_id) => format!(" (conversation `{thread_id}`)"),
            None => " (no conversation yet)".to_owned(),
        };
        if role.is_empty() {
            text.push_str(&format!("\n- {}{place}", mate.name.trim()));
        } else {
            text.push_str(&format!("\n- {}{place}: {role}", mate.name.trim()));
        }
    }
    text.push_str(
        "\nOnly when you explicitly need to contact a Pal, message its conversation with `koko_thread_send`. To start a task, use `koko_agent_delegate`; do not pick someone from the roster. If you are unsure whom to contact, do not guess: ask the user.",
    );
    Some(text)
}

fn user_profile(user_context: &str) -> Option<String> {
    let user_context = user_context.trim();
    (!user_context.is_empty()).then(|| format!("## User Profile\n{user_context}"))
}

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn browser_guidance(guests: bool) -> String {
    let sign_in = if guests {
        "Other people write in this conversation, so nobody signs in to a site here: use what is public."
    } else {
        "When a site needs a sign-in, use the `ask_password` step: the user types the password into a private card and you never see it. Do not ask for a password in chat, and do not sign in where the task does not need it. Only the user pays."
    };
    format!(
        "## You have a browser\nUse the `koko_browser_*` tools to look things up on a site, fill in forms and check pages, instead of saying you cannot. The user can watch and take control. This browser belongs to this conversation alone: tabs and sign-ins from your other conversations are not in it. {sign_in} When nobody is there to answer, as in a check-in or a routine, do what needs no answer and say what is left."
    )
}

/// The whole session prompt for a Pal, capped at [`MAX_PROMPT_BYTES`].
pub(crate) fn build(input: &PromptInput) -> String {
    let identity = match input.soul.trim() {
        "" => default_identity(&input.name, &input.description),
        soul => soul.to_owned(),
    };
    let mut capability = vec![home_guidance(&input.home_dir)];
    if input.capabilities.memory && input.memory.is_some() {
        capability.push(crate::pal_memory::MEMORY_GUIDANCE.trim().to_owned());
    }
    if input.capabilities.own_skills {
        capability.push(OWN_SKILLS_GUIDANCE.to_owned());
    }
    if input.capabilities.tasks {
        capability.push(TASK_AND_TEAMMATE_GUIDANCE.to_owned());
    }
    if input.capabilities.automations {
        capability.push(AUTOMATION_GUIDANCE.to_owned());
    }
    if input.capabilities.browser && input.browser {
        capability.push(browser_guidance(input.guests));
    }
    let stable = format!("{TASK_COMPLETION_GUIDANCE}\n\n# What you can do\n\n{}", capability.join("\n\n"));
    let mut tail: Vec<String> = vec![profile_context(&input.name)];
    if !input.system_prompt.trim().is_empty() {
        tail.push(input.system_prompt.trim().to_owned());
    }
    tail.extend(input.group_instructions.clone());
    tail.extend(skill_index(&input.skills));
    if input.capabilities.tasks {
        tail.extend(roster(&input.roster));
    }
    let memory = input.memory.as_deref().map(str::trim).filter(|block| !block.is_empty() && input.capabilities.memory);
    let user = user_profile(&input.user_context);

    // Identity and the framing always fit; long user-written parts are cut from the end
    // first (system prompt, then what the Pal knows about the user, then the soul).
    let mut parts = vec![identity, stable];
    parts.extend(tail);
    parts.extend(memory.map(str::to_owned));
    parts.extend(user);
    let mut text = parts.join("\n\n");
    if text.len() > MAX_PROMPT_BYTES {
        let mut cut = MAX_PROMPT_BYTES;
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text.truncate(cut);
        text.push_str("\n\n(Cut to fit. The rest is in the Pal's folder.)");
    }
    text
}

#[cfg(test)]
#[path = "prompt_tests.rs"]
mod tests;
