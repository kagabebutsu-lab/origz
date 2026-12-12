//! Full-screen terminal UI: every account, provider, session and skill in
//! one place. Launch/login/resume suspend the TUI, run the vendor CLI with
//! its own TTY, then return here — the account switcher the vendor TUIs
//! don't have, wrapped around all of them.

use crate::history::{self, Entry};
use crate::muse;
use crate::providers;
use crate::run;
use crate::skills;
use crate::store::{self, Config};
use crossterm::event::{
    self, Event, KeyCode, KeyEventKind, KeyModifiers, MouseButton, MouseEventKind,
};
use crossterm::terminal::{
    EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode,
};
use crossterm::{ExecutableCommand, execute};
use ratatui::backend::CrosstermBackend;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{
    Block, BorderType, Borders, Clear, List, ListItem, ListState, Paragraph, Wrap,
};
use ratatui::{Frame, Terminal};
use std::collections::BTreeMap;
use std::io::{self, IsTerminal, Stdout};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::Duration;
use std::time::Instant;

const BG: Color = Color::Rgb(13, 15, 23);
const PANEL: Color = Color::Rgb(20, 23, 36);
const BORDER: Color = Color::Rgb(52, 58, 84);
const TEXT: Color = Color::Rgb(226, 232, 240);
const MUTED: Color = Color::Rgb(148, 163, 184);
const ACCENT: Color = Color::Rgb(56, 224, 200);
const VIOLET: Color = Color::Rgb(167, 139, 250);
const WARN: Color = Color::Rgb(251, 191, 36);
const BAD: Color = Color::Rgb(248, 113, 113);
const GOOD: Color = Color::Rgb(74, 222, 128);

fn provider_color(p: &str) -> Color {
    match p {
        "claude" => Color::Rgb(217, 119, 87),
        "codex" => Color::Rgb(16, 163, 127),
        "copilot" => Color::Rgb(88, 166, 255),
        "muse" => Color::Rgb(56, 189, 248),
        "pi" => VIOLET,
        _ => ACCENT,
    }
}

#[derive(Clone, Copy, PartialEq)]
enum View {
    Chat,
    Dashboard,
    Accounts,
    History,
    Skills,
    Doctor,
    Panel,
}
impl View {
    const ALL: [View; 6] = [
        View::Chat,
        View::Dashboard,
        View::Accounts,
        View::History,
        View::Skills,
        View::Doctor,
    ];
    fn title(self) -> &'static str {
        match self {
            View::Chat => "Chat",
            View::Dashboard => "Dashboard",
            View::Accounts => "Accounts",
            View::History => "History",
            View::Skills => "Skills",
            View::Doctor => "Doctor",
            View::Panel => "Panel",
        }
    }
}

enum Action {
    None,
    Quit,
    Launch(String),
    Login(String),
    Resume(Entry),
    Chat(String, String),
    LoadThreads(String),
    OpenThread(String, Option<String>),
    NewSideChat(String),
    FetchPanel(String, String),
    Copy(String),
    Update,
    UseLogin(String, muse::LoginCandidate),
}

#[derive(Default, Clone)]
struct Totals {
    sessions: usize,
    input: u64,
    output: u64,
    cost: f64,
}

struct App {
    cfg: Config,
    view: View,
    accounts: Vec<String>,
    selected: usize,
    history: Vec<Entry>,
    hist_selected: usize,
    skills: Vec<(String, String)>,
    skill_selected: usize,
    totals: BTreeMap<String, Totals>,
    filter: String,
    filtering: bool,
    palette: bool,
    help: bool,
    status: String,
    list_area: Rect,
    chat_input: String,
    transcript: Vec<(String, String)>,
    sidebar: bool,
    sidebar_focus: bool,
    threads: Vec<(String, String, bool)>,
    thread_selected: usize,
    active_thread: Option<String>,
    panel_title: String,
    panel_lines: Vec<String>,
    busy: Option<(u64, String, Instant)>,
    job_gen: u64,
    login_picker: Option<(String, Vec<muse::LoginCandidate>, usize)>,
    sidebar_area: Rect,
}

impl App {
    fn new(cfg: Config) -> App {
        let mut app = App {
            cfg,
            view: View::Chat,
            accounts: Vec::new(),
            selected: 0,
            history: Vec::new(),
            hist_selected: 0,
            skills: Vec::new(),
            skill_selected: 0,
            totals: BTreeMap::new(),
            filter: String::new(),
            filtering: false,
            palette: false,
            help: false,
            status: "Enter launch · l login · d default · / filter · Ctrl+P palette · ? help · q quit".into(),
            list_area: Rect::default(),
            chat_input: String::new(),
            transcript: vec![(
                "origz".into(),
                "Sesi Muse memakai akun muse.ai ini (slot muse-office).                  Ketik prompt, Enter kirim. Ctrl+P ganti akun, Tab pindah view."
                    .into(),
            )],
            sidebar: true,
            sidebar_focus: false,
            threads: Vec::new(),
            thread_selected: 0,
            active_thread: None,
            panel_title: String::new(),
            panel_lines: Vec::new(),
            busy: None,
            job_gen: 0,
            login_picker: None,
            sidebar_area: Rect::default(),
        };
        app.refresh_local();
        // The Muse session is the owner's current muse.ai account.
        if let Some(i) = app.accounts.iter().position(|a| a == "muse-office") {
            app.selected = i;
        } else if let Some(d) = app.cfg.default.clone()
            && let Some(i) = app.accounts.iter().position(|a| a == &d)
        {
            app.selected = i;
        }
        app
    }

    fn refresh(&mut self) {
        if let Ok(cfg) = store::load() {
            self.cfg = cfg;
        }
        self.refresh_local();
    }

    fn refresh_local(&mut self) {
        self.accounts = self
            .cfg
            .accounts
            .keys()
            .filter(|n| {
                self.filter.is_empty()
                    || n.to_lowercase().contains(&self.filter.to_lowercase())
                    || self.cfg.accounts[*n]
                        .provider
                        .contains(&self.filter.to_lowercase())
            })
            .cloned()
            .collect();
        self.selected = self.selected.min(self.accounts.len().saturating_sub(1));
        self.history = history::collect(&self.cfg);
        self.hist_selected = self.hist_selected.min(self.history.len().saturating_sub(1));
        self.skills = skills::list()
            .unwrap_or_default()
            .into_iter()
            .map(|(n, d, _)| (n, d))
            .collect();
        self.totals.clear();
        for e in &self.history {
            let t = self.totals.entry(e.account.clone()).or_default();
            t.sessions += 1;
            t.input += e.input_tokens;
            t.output += e.output_tokens;
            t.cost += e.cost;
        }
    }

    fn current(&self) -> Option<&String> {
        self.accounts.get(self.selected)
    }

    fn move_sel(&mut self, delta: i32) {
        let (sel, len) = match self.view {
            View::History => (&mut self.hist_selected, self.history.len()),
            View::Skills => (&mut self.skill_selected, self.skills.len()),
            _ => (&mut self.selected, self.accounts.len()),
        };
        if len == 0 {
            return;
        }
        *sel = (*sel as i32 + delta).clamp(0, len as i32 - 1) as usize;
    }

    fn slash_command(&mut self, account: &str, cmd: &str) -> Action {
        match cmd {
            "help" => {
                self.help = true;
                Action::None
            }
            "main" => Action::OpenThread(account.to_string(), None),
            "new" => Action::NewSideChat(account.to_string()),
            "threads" | "chats" => {
                self.sidebar = true;
                self.sidebar_focus = true;
                Action::LoadThreads(account.to_string())
            }
            "feed" => Action::FetchPanel(account.to_string(), "Feed".into()),
            "goals" => Action::FetchPanel(account.to_string(), "Goals".into()),
            "ideas" => Action::FetchPanel(account.to_string(), "Ideas".into()),
            "tasks" => Action::FetchPanel(account.to_string(), "Tasks".into()),
            "mail" => Action::FetchPanel(account.to_string(), "Mail".into()),
            "files" => Action::FetchPanel(account.to_string(), "Files".into()),
            "login" => Action::Login(account.to_string()),
            "update" => Action::Update,
            "doctor" => {
                self.view = View::Doctor;
                Action::None
            }
            cmd if cmd.starts_with("account ") => {
                let name = cmd.trim_start_matches("account ").trim();
                if let Some(i) = self.accounts.iter().position(|a| a == name) {
                    self.selected = i;
                    self.active_thread = None;
                    self.status = format!("switched to {name}");
                } else {
                    self.status = format!("no account {name} — /add muse {name}");
                }
                Action::None
            }
            cmd if cmd.starts_with("add ") => {
                let parts: Vec<&str> = cmd.split_whitespace().collect();
                if parts.len() == 3 {
                    let (provider, name) = (parts[1], parts[2]);
                    self.cfg.accounts.insert(
                        name.to_string(),
                        store::Account {
                            provider: provider.to_string(),
                            runtime: "wrap".into(),
                            dir: None,
                            env: Default::default(),
                        },
                    );
                    let _ = store::save(&self.cfg);
                    self.refresh_local();
                    if let Some(i) = self.accounts.iter().position(|a| a == name) {
                        self.selected = i;
                    }
                    self.status = format!("added {name} ({provider}) · /login to sign in");
                } else {
                    self.status = "usage: /add <provider> <name>".into();
                }
                Action::None
            }
            "status" => {
                self.transcript.push((
                    "origz".into(),
                    format!(
                        "account {account} · thread {} · {} side chats loaded",
                        self.active_thread.as_deref().unwrap_or("main"),
                        self.threads.len()
                    ),
                ));
                Action::None
            }
            other => {
                self.transcript.push((
                    "origz".into(),
                    format!("unknown /{other} — try /help /login /add /account /update /threads /new /main"),
                ));
                Action::None
            }
        }
    }

    fn on_key(&mut self, code: KeyCode, mods: KeyModifiers) -> Action {
        // Login picker overlay: choose which browser profile to import.
        if let Some((account, candidates, selected)) = self.login_picker.clone() {
            match code {
                KeyCode::Esc | KeyCode::Char('q') => self.login_picker = None,
                KeyCode::Down | KeyCode::Char('j') => {
                    let next = (selected + 1).min(candidates.len().saturating_sub(1));
                    self.login_picker = Some((account, candidates, next));
                }
                KeyCode::Up | KeyCode::Char('k') => {
                    self.login_picker = Some((account, candidates, selected.saturating_sub(1)));
                }
                KeyCode::Char(c @ '1'..='9') => {
                    let i = c as usize - '1' as usize;
                    if i < candidates.len() {
                        self.login_picker = Some((account, candidates, i));
                    }
                }
                KeyCode::Enter => {
                    self.login_picker = None;
                    if let Some(candidate) = candidates.into_iter().nth(selected) {
                        return Action::UseLogin(account, candidate);
                    }
                }
                _ => {}
            }
            return Action::None;
        }
        // Global login shortcut, works in every view including Chat.
        if mods.contains(KeyModifiers::CONTROL)
            && code == KeyCode::Char('l')
            && let Some(account) = self.current().cloned()
        {
            return Action::Login(account);
        }
        // Alt+←/→ cycle sections from anywhere.
        if mods.contains(KeyModifiers::ALT) && matches!(code, KeyCode::Left | KeyCode::Right) {
            let i = View::ALL.iter().position(|v| *v == self.view).unwrap_or(0);
            let next = if code == KeyCode::Right {
                (i + 1) % View::ALL.len()
            } else {
                (i + View::ALL.len() - 1) % View::ALL.len()
            };
            self.view = View::ALL[next];
            self.sidebar_focus = false;
            return Action::None;
        }
        if self.help {
            self.help = false;
            return Action::None;
        }
        // muse-cli TUI shortcuts: Alt+1..7 panels, Ctrl+B sidebar,
        // Ctrl+N new side chat, Ctrl+K palette, F1 help.
        if mods.contains(KeyModifiers::ALT)
            && let KeyCode::Char(c @ '1'..='7') = code
        {
            let account = self.current().cloned().unwrap_or_default();
            return match c {
                '1' => {
                    self.view = View::Chat;
                    Action::LoadThreads(account)
                }
                '2' => Action::FetchPanel(account, "Feed".into()),
                '3' => Action::FetchPanel(account, "Goals".into()),
                '4' => Action::FetchPanel(account, "Ideas".into()),
                '5' => Action::FetchPanel(account, "Tasks".into()),
                '6' => Action::FetchPanel(account, "Mail".into()),
                _ => Action::FetchPanel(account, "Files".into()),
            };
        }
        if code == KeyCode::F(1) {
            self.help = true;
            return Action::None;
        }
        if mods.contains(KeyModifiers::CONTROL) && code == KeyCode::Char('b') {
            self.sidebar = !self.sidebar;
            self.sidebar_focus = self.sidebar;
            return Action::None;
        }
        if mods.contains(KeyModifiers::CONTROL) && code == KeyCode::Char('n') {
            let account = self.current().cloned().unwrap_or_default();
            self.view = View::Chat;
            return Action::NewSideChat(account);
        }
        if mods.contains(KeyModifiers::CONTROL)
            && (code == KeyCode::Char('p') || code == KeyCode::Char('k'))
        {
            self.palette = !self.palette;
            self.filtering = self.palette;
            if self.palette {
                self.view = View::Accounts;
            }
            return Action::None;
        }
        if self.busy.is_some()
            && (code == KeyCode::Esc
                || (mods.contains(KeyModifiers::CONTROL) && code == KeyCode::Char('c')))
        {
            self.job_gen += 1;
            self.busy = None;
            self.status = "cancelled (result will be ignored)".into();
            return Action::None;
        }
        if self.view == View::Chat && !self.filtering {
            if self.sidebar_focus {
                match code {
                    KeyCode::Tab | KeyCode::Esc => self.sidebar_focus = false,
                    KeyCode::Char('j') | KeyCode::Down => {
                        self.thread_selected =
                            (self.thread_selected + 1).min(self.threads.len().saturating_sub(1));
                    }
                    KeyCode::Char('k') | KeyCode::Up => {
                        self.thread_selected = self.thread_selected.saturating_sub(1);
                    }
                    KeyCode::Enter => {
                        self.sidebar_focus = false;
                        let account = self.current().cloned().unwrap_or_default();
                        let thread = self
                            .threads
                            .get(self.thread_selected)
                            .map(|(id, _, _)| id.clone());
                        return Action::OpenThread(account, thread);
                    }
                    _ => {}
                }
                return Action::None;
            }
            match code {
                KeyCode::Tab => {
                    self.sidebar = true;
                    self.sidebar_focus = true;
                    let account = self.current().cloned().unwrap_or_default();
                    return Action::LoadThreads(account);
                }
                KeyCode::Esc => {
                    self.view = View::Dashboard;
                    return Action::None;
                }
                KeyCode::Char('c') if mods.contains(KeyModifiers::CONTROL) => {
                    if self.chat_input.is_empty() {
                        return Action::Quit;
                    }
                    self.chat_input.clear();
                    return Action::None;
                }
                KeyCode::Char('r') if mods.contains(KeyModifiers::CONTROL) => {
                    // Quote the last agent reply into the composer.
                    if let Some((_, text)) = self.transcript.iter().rev().find(|(r, _)| r != "you")
                    {
                        let quoted: String = text.lines().map(|l| format!("> {l}\n")).collect();
                        self.chat_input = format!("{quoted}\n");
                        self.status = "quoted last reply · Esc cancel".into();
                    }
                    return Action::None;
                }
                KeyCode::Char('y') if mods.contains(KeyModifiers::CONTROL) => {
                    if let Some((_, text)) = self.transcript.iter().rev().find(|(r, _)| r != "you")
                    {
                        return Action::Copy(text.clone());
                    }
                    return Action::None;
                }
                KeyCode::Enter => {
                    let prompt = self.chat_input.trim().to_string();
                    if prompt.is_empty() {
                        return Action::None;
                    }
                    self.chat_input.clear();
                    let account = self.current().cloned().unwrap_or_default();
                    if let Some(cmd) = prompt.strip_prefix('/') {
                        return self.slash_command(&account, cmd.trim());
                    }
                    self.transcript.push(("you".into(), prompt.clone()));
                    self.status = format!("{account} lagi mikir…");
                    return Action::Chat(account, prompt);
                }
                KeyCode::Backspace => {
                    self.chat_input.pop();
                    return Action::None;
                }
                KeyCode::Char('u') if mods.contains(KeyModifiers::CONTROL) => {
                    self.chat_input.clear();
                    return Action::None;
                }
                KeyCode::Char(c) if !mods.contains(KeyModifiers::CONTROL) => {
                    self.chat_input.push(c);
                    return Action::None;
                }
                _ => return Action::None,
            }
        }
        if self.filtering {
            match code {
                KeyCode::Esc => {
                    self.filtering = false;
                    self.palette = false;
                    self.filter.clear();
                    self.refresh_local();
                }
                KeyCode::Enter => {
                    self.filtering = false;
                    self.palette = false;
                    if let Some(a) = self.current().cloned() {
                        self.view = View::Chat;
                        self.status = format!("chat with {a} · L launch full CLI");
                    }
                }
                KeyCode::Backspace => {
                    self.filter.pop();
                    self.refresh_local();
                }
                KeyCode::Down => self.move_sel(1),
                KeyCode::Up => self.move_sel(-1),
                KeyCode::Char(c) => {
                    self.filter.push(c);
                    self.selected = 0;
                    self.refresh_local();
                }
                _ => {}
            }
            return Action::None;
        }
        match code {
            KeyCode::Char('q') => Action::Quit,
            KeyCode::Esc => {
                self.view = View::Chat;
                Action::None
            }
            KeyCode::Char('?') => {
                self.help = true;
                Action::None
            }
            KeyCode::Char('/') => {
                self.filtering = true;
                self.view = View::Accounts;
                Action::None
            }
            KeyCode::Char('r') => {
                self.refresh();
                self.status = "refreshed".into();
                Action::None
            }
            KeyCode::Tab => {
                let i = View::ALL.iter().position(|v| *v == self.view).unwrap_or(0);
                self.view = View::ALL[(i + 1) % View::ALL.len()];
                Action::None
            }
            KeyCode::Char(c @ '1'..='6') => {
                self.view = View::ALL[c as usize - '1' as usize];
                Action::None
            }
            KeyCode::Down | KeyCode::Char('j') => {
                self.move_sel(1);
                Action::None
            }
            KeyCode::Up | KeyCode::Char('k') => {
                self.move_sel(-1);
                Action::None
            }
            KeyCode::Char('g') => {
                self.selected = 0;
                self.hist_selected = 0;
                Action::None
            }
            KeyCode::Char('G') => {
                self.selected = self.accounts.len().saturating_sub(1);
                self.hist_selected = self.history.len().saturating_sub(1);
                Action::None
            }
            KeyCode::Char('d') => {
                if let Some(a) = self.current().cloned() {
                    self.cfg.default = Some(a.clone());
                    let _ = store::save(&self.cfg);
                    self.status = format!("default account: {a}");
                }
                Action::None
            }
            KeyCode::Char('l') => match self.current().cloned() {
                Some(a) => Action::Login(a),
                None => Action::None,
            },
            KeyCode::Char('L') => match self.current().cloned() {
                Some(a) => Action::Launch(a),
                None => Action::None,
            },
            KeyCode::Enter => match self.view {
                View::History => match self.history.get(self.hist_selected).cloned() {
                    Some(e) => Action::Resume(e),
                    None => Action::None,
                },
                _ => {
                    if let Some(a) = self.current().cloned() {
                        self.view = View::Chat;
                        self.status = format!("chat with {a} · L launch full CLI");
                    }
                    Action::None
                }
            },
            _ => Action::None,
        }
    }
}

fn fmt_tokens(n: u64) -> String {
    if n >= 1_000_000 {
        format!("{:.1}M", n as f64 / 1e6)
    } else if n >= 1_000 {
        format!("{:.1}k", n as f64 / 1e3)
    } else {
        n.to_string()
    }
}

fn bar(value: f64, max: f64, width: usize) -> String {
    if max <= 0.0 {
        return "░".repeat(width);
    }
    let filled = ((value / max) * width as f64).round() as usize;
    format!(
        "{}{}",
        "█".repeat(filled.min(width)),
        "░".repeat(width - filled.min(width))
    )
}

fn panel(title: &str) -> Block<'_> {
    Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(BORDER))
        .style(Style::default().bg(PANEL))
        .title(Span::styled(
            format!(" {title} "),
            Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
        ))
}

fn account_ready(app: &App, name: &str) -> (bool, String) {
    let Some(acct) = app.cfg.accounts.get(name) else {
        return (false, "missing".into());
    };
    if acct.provider == "muse" {
        // Personal muse.ai agent: ready when the browser login is imported.
        return if muse::has_login(name) {
            (true, "ready · muse.ai".into())
        } else {
            (false, "login needed: origz muse auth export".into())
        };
    }
    let bin = providers::bin_for(acct);
    if providers::which(bin).is_none() {
        return (false, format!("{bin} not installed"));
    }
    let warnings = providers::check_account(name, acct);
    let login_warn = warnings.iter().any(|w| w.contains("no Muse provider"));
    if login_warn {
        (false, "login needed".into())
    } else {
        (true, "ready".into())
    }
}

fn draw(f: &mut Frame, app: &mut App) {
    let area = f.area();
    f.render_widget(Block::default().style(Style::default().bg(BG)), area);
    let rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(3),
            Constraint::Min(8),
            Constraint::Length(1),
        ])
        .split(area);

    // Header: brand + view tabs + totals.
    let total_sessions: usize = app.totals.values().map(|t| t.sessions).sum();
    let total_cost: f64 = app.totals.values().map(|t| t.cost).sum();
    let mut tabs = vec![
        Span::styled(
            " ◆ origz ",
            Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
        ),
        Span::styled("all your agents, one cockpit  ", Style::default().fg(MUTED)),
    ];
    for (i, v) in View::ALL.iter().enumerate() {
        let style = if *v == app.view {
            Style::default()
                .fg(BG)
                .bg(ACCENT)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default().fg(MUTED)
        };
        tabs.push(Span::styled(format!(" {} {} ", i + 1, v.title()), style));
        tabs.push(Span::raw(" "));
    }
    tabs.push(Span::styled(
        format!(
            " {} accounts · {} sessions · ${:.2}",
            app.cfg.accounts.len(),
            total_sessions,
            total_cost
        ),
        Style::default().fg(VIOLET),
    ));
    f.render_widget(
        Paragraph::new(Line::from(tabs)).block(panel("origz")),
        rows[0],
    );

    match app.view {
        View::Chat => draw_chat(f, app, rows[1]),
        View::Panel => draw_panel(f, app, rows[1]),
        View::Dashboard | View::Accounts => draw_accounts(f, app, rows[1]),
        View::History => draw_history(f, app, rows[1]),
        View::Skills => draw_skills(f, app, rows[1]),
        View::Doctor => draw_doctor(f, app, rows[1]),
    }

    let footer = if app.filtering {
        format!(" /{}▌  Enter launch · Esc clear", app.filter)
    } else {
        format!(" {}", app.status)
    };
    f.render_widget(
        Paragraph::new(footer).style(Style::default().fg(MUTED).bg(BG)),
        rows[2],
    );

    if let Some((account, candidates, selected)) = &app.login_picker {
        let width = area.width.saturating_sub(8).min(90);
        let height = (candidates.len() as u16 + 6).min(area.height.saturating_sub(4));
        let popup = Rect {
            x: (area.width.saturating_sub(width)) / 2,
            y: (area.height.saturating_sub(height)) / 2,
            width,
            height,
        };
        f.render_widget(ratatui::widgets::Clear, popup);
        let mut lines = vec![Line::from(Span::styled(
            format!("Login {account} — pilih profil browser (↑↓/angka, Enter, Esc)"),
            Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
        ))];
        for (i, c) in candidates.iter().enumerate() {
            let style = if i == *selected {
                Style::default()
                    .fg(BG)
                    .bg(ACCENT)
                    .add_modifier(Modifier::BOLD)
            } else {
                Style::default().fg(TEXT)
            };
            lines.push(Line::from(Span::styled(
                format!(" {}. {} ", i + 1, c.label()),
                style,
            )));
        }
        lines.push(Line::from(Span::styled(
            "Profil = akun muse.ai yang sedang login di profil itu.",
            Style::default().fg(MUTED),
        )));
        f.render_widget(Paragraph::new(lines).block(panel("login · Ctrl+L")), popup);
    }
    if app.help {
        draw_help(f, area);
    }
    if app.palette {
        draw_palette(f, app, area);
    }
}

fn copy_osc52(text: &str) -> String {
    // OSC 52 clipboard write; terminal must support/enable it.
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bytes = text.as_bytes();
    let mut encoded = String::new();
    for chunk in bytes.chunks(3) {
        let n = chunk.len();
        let b = [
            chunk[0] as u32,
            *chunk.get(1).unwrap_or(&0) as u32,
            *chunk.get(2).unwrap_or(&0) as u32,
        ];
        let v = (b[0] << 16) | (b[1] << 8) | b[2];
        encoded.push(TABLE[(v >> 18) as usize & 63] as char);
        encoded.push(TABLE[(v >> 12) as usize & 63] as char);
        encoded.push(if n > 1 {
            TABLE[(v >> 6) as usize & 63] as char
        } else {
            '='
        });
        encoded.push(if n > 2 {
            TABLE[v as usize & 63] as char
        } else {
            '='
        });
    }
    use std::io::Write;
    let mut out = std::io::stdout();
    let _ = write!(out, "\x1b]52;c;{encoded}\x07");
    let _ = out.flush();
    "copied last reply (OSC 52)".into()
}

fn draw_panel(f: &mut Frame, app: &mut App, area: Rect) {
    let lines: Vec<Line> = if app.panel_lines.is_empty() {
        vec![Line::from("loading… (Alt+1 back to Chat)")]
    } else {
        app.panel_lines
            .iter()
            .map(|l| Line::from(l.clone()))
            .collect()
    };
    f.render_widget(
        Paragraph::new(lines)
            .block(panel(&format!(
                "{} · Alt+1 Chat · Alt+2 Feed · Alt+3 Goals · Alt+4 Ideas · Alt+5 Tasks · Alt+6 Mail · Alt+7 Files",
                app.panel_title
            )))
            .wrap(Wrap { trim: false }),
        area,
    );
}

fn draw_chat(f: &mut Frame, app: &mut App, area: Rect) {
    let area = if app.sidebar && area.width >= 90 {
        let cols = Layout::default()
            .direction(Direction::Horizontal)
            .constraints([Constraint::Length(30), Constraint::Min(40)])
            .split(area);
        app.sidebar_area = cols[0];
        let mut lines = vec![Line::from(Span::styled(
            if app.active_thread.is_none() {
                "● main chat"
            } else {
                "○ main chat (/main)"
            },
            Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
        ))];
        if app.threads.is_empty() {
            lines.push(Line::from("Tab: load side chats"));
        }
        for (i, (id, title, pinned)) in app.threads.iter().enumerate() {
            let marker = if app.active_thread.as_deref() == Some(id.as_str()) {
                "●"
            } else if *pinned {
                "📌"
            } else {
                "○"
            };
            let style = if app.sidebar_focus && i == app.thread_selected {
                Style::default().fg(TEXT).add_modifier(Modifier::BOLD)
            } else {
                Style::default().fg(MUTED)
            };
            lines.push(Line::from(Span::styled(format!("{marker} {title}"), style)));
        }
        lines.push(Line::raw(""));
        lines.push(Line::from("Ctrl+N new · Ctrl+B hide"));
        f.render_widget(
            Paragraph::new(lines)
                .block(panel(if app.sidebar_focus {
                    "Chats — j/k Enter"
                } else {
                    "Chats — Tab"
                }))
                .wrap(Wrap { trim: false }),
            cols[0],
        );
        cols[1]
    } else {
        area
    };
    let rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Min(6), Constraint::Length(3)])
        .split(area);
    let account = app.current().cloned().unwrap_or_else(|| "-".into());
    let provider = app
        .cfg
        .accounts
        .get(&account)
        .map(|a| a.provider.clone())
        .unwrap_or_default();
    let label = if provider == "muse" {
        format!("{account} · Muse · akun muse.ai ini")
    } else {
        format!("{account} · {provider}")
    };
    let mut lines: Vec<Line> = Vec::new();
    for (role, text) in &app.transcript {
        let color = if role == "you" { ACCENT } else { VIOLET };
        lines.push(Line::from(Span::styled(
            role.clone(),
            Style::default().fg(color).add_modifier(Modifier::BOLD),
        )));
        for l in text.lines() {
            lines.push(Line::from(l.to_string()));
        }
        lines.push(Line::raw(""));
    }
    // Keep the tail visible.
    let height = rows[0].height.saturating_sub(2) as usize;
    if lines.len() > height && height > 0 {
        lines = lines.split_off(lines.len() - height);
    }
    f.render_widget(
        Paragraph::new(lines)
            .block(panel(&label))
            .wrap(Wrap { trim: false }),
        rows[0],
    );
    f.render_widget(
        Paragraph::new(format!("> {}▌", app.chat_input))
            .style(Style::default().fg(TEXT))
            .block(panel(
                "Prompt — Enter kirim · /help · Tab chats · Ctrl+K palette · Alt+1-7 panels",
            )),
        rows[1],
    );
}

fn draw_accounts(f: &mut Frame, app: &mut App, area: Rect) {
    let wide = area.width >= 100;
    let cols = Layout::default()
        .direction(Direction::Horizontal)
        .constraints(if wide {
            vec![Constraint::Percentage(46), Constraint::Percentage(54)]
        } else {
            vec![Constraint::Percentage(100)]
        })
        .split(area);
    app.list_area = cols[0];

    let max_cost = app.totals.values().map(|t| t.cost).fold(0.0f64, f64::max);
    let items: Vec<ListItem> = app
        .accounts
        .iter()
        .map(|name| {
            let acct = &app.cfg.accounts[name];
            let (ready, _) = account_ready(app, name);
            let t = app.totals.get(name).cloned().unwrap_or_default();
            let mark = if app.cfg.default.as_deref() == Some(name.as_str()) {
                "★"
            } else {
                " "
            };
            let dot = if ready { "●" } else { "○" };
            ListItem::new(vec![
                Line::from(vec![
                    Span::styled(format!("{mark} "), Style::default().fg(WARN)),
                    Span::styled(
                        format!("{dot} "),
                        Style::default().fg(if ready { GOOD } else { BAD }),
                    ),
                    Span::styled(
                        name.clone(),
                        Style::default().fg(TEXT).add_modifier(Modifier::BOLD),
                    ),
                    Span::styled(
                        format!("  {} · {}", acct.provider, acct.runtime),
                        Style::default().fg(provider_color(&acct.provider)),
                    ),
                ]),
                Line::from(Span::styled(
                    format!(
                        "    {} sessions · {} in · {} out · ${:.2} {}",
                        t.sessions,
                        fmt_tokens(t.input),
                        fmt_tokens(t.output),
                        t.cost,
                        bar(t.cost, max_cost, 10)
                    ),
                    Style::default().fg(MUTED),
                )),
            ])
        })
        .collect();
    let title = if app.filter.is_empty() {
        "Accounts — Enter to launch".to_string()
    } else {
        format!("Accounts /{}", app.filter)
    };
    let list = List::new(items)
        .block(panel(&title))
        .highlight_style(
            Style::default()
                .bg(Color::Rgb(30, 41, 59))
                .add_modifier(Modifier::BOLD),
        )
        .highlight_symbol("▸ ");
    let mut state = ListState::default();
    if !app.accounts.is_empty() {
        state.select(Some(app.selected));
    }
    f.render_stateful_widget(list, cols[0], &mut state);

    if !wide {
        return;
    }
    // Detail panel.
    let mut lines: Vec<Line> = Vec::new();
    if let Some(name) = app.current().cloned() {
        let acct = app.cfg.accounts[&name].clone();
        let (ready, why) = account_ready(app, &name);
        let t = app.totals.get(&name).cloned().unwrap_or_default();
        let dir = store::account_dir(&name, &acct);
        lines.push(Line::from(Span::styled(
            name.clone(),
            Style::default()
                .fg(provider_color(&acct.provider))
                .add_modifier(Modifier::BOLD),
        )));
        lines.push(Line::from(format!(
            "{} · {} runtime · {}",
            acct.provider,
            acct.runtime,
            if ready { "ready" } else { &why }
        )));
        lines.push(Line::from(Span::styled(
            dir.display().to_string(),
            Style::default().fg(MUTED),
        )));
        lines.push(Line::raw(""));
        lines.push(Line::from(format!(
            "sessions {}   input {}   output {}   cost ${:.4}",
            t.sessions,
            fmt_tokens(t.input),
            fmt_tokens(t.output),
            t.cost
        )));
        lines.push(Line::raw(""));
        lines.push(Line::from(Span::styled(
            "Recent sessions",
            Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
        )));
        for e in app.history.iter().filter(|e| e.account == name).take(6) {
            lines.push(Line::from(Span::styled(
                format!(
                    "· {}",
                    if e.first_prompt.is_empty() {
                        e.id.clone()
                    } else {
                        e.first_prompt.clone()
                    }
                ),
                Style::default().fg(MUTED),
            )));
        }
        lines.push(Line::raw(""));
        lines.push(Line::from(Span::styled(
            "Enter launch · l login · d set default · Tab next view",
            Style::default().fg(VIOLET),
        )));
        if app.view == View::Dashboard {
            lines.push(Line::raw(""));
            lines.push(Line::from(Span::styled(
                "Providers",
                Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
            )));
            for p in providers::PROVIDERS {
                let ok = providers::which(p.bin).is_some();
                lines.push(Line::from(vec![
                    Span::styled(
                        if ok { "● " } else { "○ " },
                        Style::default().fg(if ok { GOOD } else { BAD }),
                    ),
                    Span::styled(
                        format!("{:<8}", p.id),
                        Style::default().fg(provider_color(p.id)),
                    ),
                    Span::styled(
                        if ok { "installed" } else { p.install },
                        Style::default().fg(MUTED),
                    ),
                ]));
            }
        }
    } else {
        lines.push(Line::from(
            "No accounts match. Press / to filter, Esc to clear.",
        ));
        lines.push(Line::from("Add one: origz add muse --name muse-office"));
    }
    f.render_widget(
        Paragraph::new(lines)
            .block(panel("Detail"))
            .wrap(Wrap { trim: false }),
        cols[1],
    );
}

fn draw_history(f: &mut Frame, app: &mut App, area: Rect) {
    app.list_area = area;
    let items: Vec<ListItem> = app
        .history
        .iter()
        .map(|e| {
            ListItem::new(vec![
                Line::from(vec![
                    Span::styled(
                        format!("{:<18}", e.account),
                        Style::default().fg(provider_color(&e.provider)),
                    ),
                    Span::styled(
                        if e.first_prompt.is_empty() {
                            e.id.clone()
                        } else {
                            e.first_prompt.clone()
                        },
                        Style::default().fg(TEXT),
                    ),
                ]),
                Line::from(Span::styled(
                    format!(
                        "    {} · {} in · {} out · ${:.4}",
                        e.cwd,
                        fmt_tokens(e.input_tokens),
                        fmt_tokens(e.output_tokens),
                        e.cost
                    ),
                    Style::default().fg(MUTED),
                )),
            ])
        })
        .collect();
    let list = List::new(items)
        .block(panel("History — Enter to resume in its own account"))
        .highlight_style(Style::default().bg(Color::Rgb(30, 41, 59)))
        .highlight_symbol("▸ ");
    let mut state = ListState::default();
    if !app.history.is_empty() {
        state.select(Some(app.hist_selected));
    }
    f.render_stateful_widget(list, area, &mut state);
}

fn draw_skills(f: &mut Frame, app: &mut App, area: Rect) {
    app.list_area = area;
    let items: Vec<ListItem> = app
        .skills
        .iter()
        .map(|(n, d)| {
            ListItem::new(vec![
                Line::from(Span::styled(
                    n.clone(),
                    Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
                )),
                Line::from(Span::styled(
                    format!("    {}", d.chars().take(110).collect::<String>()),
                    Style::default().fg(MUTED),
                )),
            ])
        })
        .collect();
    let list = List::new(items)
        .block(panel("Shared skills (~/.agents/skills)"))
        .highlight_style(Style::default().bg(Color::Rgb(30, 41, 59)))
        .highlight_symbol("▸ ");
    let mut state = ListState::default();
    if !app.skills.is_empty() {
        state.select(Some(app.skill_selected));
    }
    f.render_stateful_widget(list, area, &mut state);
}

fn draw_doctor(f: &mut Frame, app: &mut App, area: Rect) {
    let mut lines = vec![Line::from(Span::styled(
        format!("origz home {}", store::origz_home().display()),
        Style::default().fg(MUTED),
    ))];
    for p in providers::PROVIDERS {
        match providers::which(p.bin) {
            Some(path) => lines.push(Line::from(vec![
                Span::styled("● ", Style::default().fg(GOOD)),
                Span::raw(format!("{:<8} {}", p.bin, path.display())),
            ])),
            None => lines.push(Line::from(vec![
                Span::styled("○ ", Style::default().fg(BAD)),
                Span::raw(format!("{:<8} install: {}", p.bin, p.install)),
            ])),
        }
    }
    lines.push(Line::raw(""));
    for (name, acct) in &app.cfg.accounts {
        let (ready, why) = account_ready(app, name);
        lines.push(Line::from(vec![
            Span::styled(
                if ready { "● " } else { "○ " },
                Style::default().fg(if ready { GOOD } else { WARN }),
            ),
            Span::raw(format!(
                "{name:<22} {} ({}) — {why}",
                acct.provider, acct.runtime
            )),
        ]));
        for w in providers::check_account(name, acct) {
            lines.push(Line::from(Span::styled(
                format!("    {w}"),
                Style::default().fg(WARN),
            )));
        }
    }
    f.render_widget(
        Paragraph::new(lines)
            .block(panel("Doctor"))
            .wrap(Wrap { trim: false }),
        area,
    );
}

fn centered(area: Rect, pct_x: u16, pct_y: u16) -> Rect {
    let v = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Percentage((100 - pct_y) / 2),
            Constraint::Percentage(pct_y),
            Constraint::Percentage((100 - pct_y) / 2),
        ])
        .split(area);
    Layout::default()
        .direction(Direction::Horizontal)
        .constraints([
            Constraint::Percentage((100 - pct_x) / 2),
            Constraint::Percentage(pct_x),
            Constraint::Percentage((100 - pct_x) / 2),
        ])
        .split(v[1])[1]
}

fn draw_help(f: &mut Frame, area: Rect) {
    let r = centered(area, 56, 62);
    let text = "\
origz TUI — every agent account in one cockpit\n\
\n\
1–6 / Tab      Chat · Dashboard · Accounts · History · Skills · Doctor\n\
j/k ↑/↓        move        g/G  first/last\n\
Enter          launch account (History: resume session)\n\
l              log in to selected account\n\
d              set selected as default\n\
/              filter accounts by name or provider\n\
Ctrl+P / Ctrl+K command palette\nAlt+1..7       Chat Feed Goals Ideas Tasks Mail Files\nTab            chat sidebar · Ctrl+B pin/hide · Ctrl+N new side chat\nCtrl+R quote last reply · Ctrl+Y copy last reply · Ctrl+C clear/quit\n/help /threads /new /main /feed /goals /tasks in chat (type, Enter to launch)\n\
r              refresh     q/Esc quit     ? this help\n\
Mouse          click an account to select it\n\
\n\
Launching suspends this TUI and gives the vendor CLI the\n\
terminal; when it exits you land back here, quota and\n\
history already refreshed. Native (pi) accounts can switch\n\
mid-session with /account <name>.\n\
\n\
Press any key to close.";
    f.render_widget(Clear, r);
    f.render_widget(
        Paragraph::new(text)
            .block(panel("Help"))
            .wrap(Wrap { trim: false }),
        r,
    );
}

fn draw_palette(f: &mut Frame, app: &App, area: Rect) {
    let r = centered(area, 52, 46);
    let mut lines = vec![Line::from(Span::styled(
        format!("> {}▌", app.filter),
        Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
    ))];
    for (i, name) in app.accounts.iter().take(9).enumerate() {
        let acct = &app.cfg.accounts[name];
        let style = if i == app.selected {
            Style::default().fg(BG).bg(ACCENT)
        } else {
            Style::default().fg(TEXT)
        };
        lines.push(Line::from(Span::styled(
            format!("  {name:<24} {} ({})", acct.provider, acct.runtime),
            style,
        )));
    }
    lines.push(Line::from(Span::styled(
        "Enter launch · Esc close",
        Style::default().fg(MUTED),
    )));
    f.render_widget(Clear, r);
    f.render_widget(Paragraph::new(lines).block(panel("Command palette")), r);
}

fn suspend(terminal: &mut Terminal<CrosstermBackend<Stdout>>) -> io::Result<()> {
    disable_raw_mode()?;
    execute!(
        terminal.backend_mut(),
        LeaveAlternateScreen,
        crossterm::event::DisableMouseCapture
    )?;
    terminal.show_cursor()?;
    Ok(())
}

fn resume(terminal: &mut Terminal<CrosstermBackend<Stdout>>) -> io::Result<()> {
    enable_raw_mode()?;
    execute!(
        terminal.backend_mut(),
        EnterAlternateScreen,
        crossterm::event::EnableMouseCapture
    )?;
    terminal.clear()?;
    Ok(())
}

pub fn run(cfg: &Config) -> io::Result<i32> {
    if !io::stdout().is_terminal() || !io::stdin().is_terminal() {
        return run::picker(cfg);
    }
    let mut app = App::new(cfg.clone());
    enable_raw_mode()?;
    let mut stdout = io::stdout();
    stdout.execute(EnterAlternateScreen)?;
    stdout.execute(crossterm::event::EnableMouseCapture)?;
    let mut terminal = Terminal::new(CrosstermBackend::new(stdout))?;
    let result = event_loop(&mut terminal, &mut app);
    let _ = suspend(&mut terminal);
    result
}

enum JobResult {
    Chat(String, Result<String, String>),
    Threads(Result<Vec<(String, String, bool)>, String>),
    OpenThread(Result<Vec<(String, String)>, String>),
    NewSideChat(String, Result<String, String>),
    Panel(String, Result<Vec<String>, String>),
    Login(String, Result<String, String>),
    Update(Result<String, String>),
    LoginCandidates(String, Vec<muse::LoginCandidate>),
}

fn spawn_job<F>(tx: &Sender<(u64, JobResult)>, job_id: u64, job: F)
where
    F: FnOnce() -> JobResult + Send + 'static,
{
    let tx = tx.clone();
    std::thread::spawn(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(job))
            .unwrap_or_else(|_| JobResult::Chat(String::new(), Err("worker panicked".into())));
        let _ = tx.send((job_id, result));
    });
}

fn event_loop(terminal: &mut Terminal<CrosstermBackend<Stdout>>, app: &mut App) -> io::Result<i32> {
    #[allow(clippy::type_complexity)]
    let (tx, rx): (Sender<(u64, JobResult)>, Receiver<(u64, JobResult)>) = channel();
    loop {
        // Drain worker results without blocking the UI.
        while let Ok((job_id, result)) = rx.try_recv() {
            if job_id != app.job_gen {
                continue; // cancelled
            }
            app.busy = None;
            match result {
                JobResult::Chat(account, Ok(text)) => {
                    app.transcript.push((account.clone(), text));
                    app.status = format!("{account} selesai");
                }
                JobResult::Chat(account, Err(e)) => {
                    app.transcript
                        .push((account.clone(), format!("error: {e}")));
                    app.status = format!("{account}: {e}");
                }
                JobResult::Threads(Ok(threads)) => {
                    app.status = format!("{} side chats", threads.len());
                    app.threads = threads;
                }
                JobResult::Threads(Err(e)) => app.status = format!("threads: {e}"),
                JobResult::OpenThread(Ok(lines)) if !lines.is_empty() => {
                    app.transcript = lines;
                    app.status = "thread loaded".into();
                }
                JobResult::OpenThread(Ok(_)) => app.status = "empty thread".into(),
                JobResult::OpenThread(Err(e)) => app.status = format!("history: {e}"),
                JobResult::NewSideChat(account, Ok(sid)) => {
                    app.active_thread = Some(sid);
                    app.transcript = vec![(
                        "origz".into(),
                        "Side chat baru. Ketik prompt pertama.".into(),
                    )];
                    app.status = "new side chat".into();
                    let _ = account;
                }
                JobResult::NewSideChat(_, Err(e)) => app.status = format!("new side chat: {e}"),
                JobResult::Panel(kind, Ok(lines)) => {
                    app.panel_title = kind;
                    app.panel_lines = lines;
                }
                JobResult::Login(account, Ok(msg)) => {
                    app.transcript.push(("origz".into(), msg));
                    app.status = format!("login {account} OK");
                    app.refresh_local();
                }
                JobResult::Login(account, Err(e)) => {
                    app.transcript
                        .push(("origz".into(), format!("login {account}: {e}")));
                    app.status = format!("login {account}: {e}");
                }
                JobResult::LoginCandidates(account, candidates) => {
                    if candidates.is_empty() {
                        app.transcript.push((
                            "origz".into(),
                            "no muse.ai login in any browser profile — log in at muse.ai first, then Ctrl+L".into(),
                        ));
                        app.status = "no browser login found".into();
                    } else if candidates.len() == 1 {
                        app.status = format!("found {} — importing…", candidates[0].label());
                        app.login_picker = Some((account, candidates, 0));
                    } else {
                        app.status = format!(
                            "{} browser profiles with muse.ai login — pick one",
                            candidates.len()
                        );
                        app.login_picker = Some((account, candidates, 0));
                    }
                }
                JobResult::Update(Ok(msg)) => {
                    app.transcript.push(("origz".into(), msg));
                    app.status = "updated — restart origz to use the new binary".into();
                }
                JobResult::Update(Err(e)) => app.status = format!("update: {e}"),
                JobResult::Panel(kind, Err(e)) => {
                    app.panel_title = kind;
                    app.panel_lines = vec![format!("error: {e}")];
                }
            }
        }
        if let Some((_, label, since)) = &app.busy {
            app.status = format!("◐ {label}… {}s · Esc cancel", since.elapsed().as_secs());
        }
        terminal.draw(|f| draw(f, app))?;
        if !event::poll(Duration::from_millis(50))? {
            continue;
        }
        let action = match event::read()? {
            Event::Key(key) if key.kind == KeyEventKind::Press => {
                app.on_key(key.code, key.modifiers)
            }
            Event::Mouse(m) if m.kind == MouseEventKind::Down(MouseButton::Left) && m.row == 1 => {
                // Click a header tab: brand+tagline occupy ~38 cols.
                let mut x = 39u16;
                for v in View::ALL {
                    let w = v.title().len() as u16 + 5;
                    if m.column >= x && m.column < x + w {
                        app.view = v;
                        app.sidebar_focus = false;
                        break;
                    }
                    x += w;
                }
                Action::None
            }
            Event::Mouse(m)
                if m.kind == MouseEventKind::Down(MouseButton::Left)
                    && app.view == View::Chat
                    && m.column >= app.sidebar_area.x
                    && m.column < app.sidebar_area.x + app.sidebar_area.width
                    && m.row > app.sidebar_area.y
                    && m.row < app.sidebar_area.y + app.sidebar_area.height =>
            {
                app.sidebar_focus = true;
                let idx = (m.row - app.sidebar_area.y - 1) as usize;
                if idx == 0 {
                    app.active_thread = None;
                    app.sidebar_focus = false;
                    app.status = "main chat".into();
                    Action::None
                } else if let Some((id, _, _)) = app.threads.get(idx - 1).cloned() {
                    app.thread_selected = idx - 1;
                    app.sidebar_focus = false;
                    match app.current().cloned() {
                        Some(account) => Action::OpenThread(account, Some(id)),
                        None => Action::None,
                    }
                } else {
                    Action::None
                }
            }
            Event::Mouse(m)
                if m.kind == MouseEventKind::Down(MouseButton::Left)
                    && m.column >= app.list_area.x
                    && m.column < app.list_area.x + app.list_area.width
                    && m.row > app.list_area.y
                    && m.row < app.list_area.y + app.list_area.height =>
            {
                // Each account row is two lines tall, inside the border.
                let idx = ((m.row - app.list_area.y - 1) / 2) as usize;
                match app.view {
                    View::History => {
                        if idx < app.history.len() {
                            app.hist_selected = idx;
                        }
                    }
                    View::Skills => {
                        if idx < app.skills.len() {
                            app.skill_selected = idx;
                        }
                    }
                    _ => {
                        if idx < app.accounts.len() {
                            app.selected = idx;
                        }
                    }
                }
                Action::None
            }
            _ => Action::None,
        };
        match action {
            Action::None => {}
            Action::Quit => return Ok(0),
            Action::Launch(name) => {
                suspend(terminal)?;
                let code = run::run_account(&app.cfg, &name, &[], false);
                resume(terminal)?;
                app.refresh();
                app.status = match code {
                    Ok(c) => format!("{name} exited ({c}) — back in origz"),
                    Err(e) => format!("{name}: {e}"),
                };
            }
            Action::Login(name) => {
                let is_muse = app
                    .cfg
                    .accounts
                    .get(&name)
                    .map(|a| a.provider == "muse")
                    .unwrap_or(name.contains("muse"));
                if is_muse {
                    // In-app login: browser cookie export + gateway verify
                    // on the worker; the TUI stays open and responsive.
                    app.view = View::Chat;
                    app.job_gen += 1;
                    let job_id = app.job_gen;
                    app.busy = Some((
                        job_id,
                        format!("scanning browser profiles for {name}"),
                        Instant::now(),
                    ));
                    spawn_job(&tx, job_id, move || {
                        JobResult::LoginCandidates(name, muse::login_candidates())
                    });
                } else {
                    suspend(terminal)?;
                    let code = crate::login_account(&app.cfg, &name);
                    resume(terminal)?;
                    app.refresh();
                    app.status = match code {
                        Ok(c) => format!("login {name} finished ({c})"),
                        Err(e) => format!("login {name}: {e}"),
                    };
                }
            }
            Action::UseLogin(name, candidate) => {
                app.job_gen += 1;
                let job_id = app.job_gen;
                app.busy = Some((
                    job_id,
                    format!("login {} from {}", name, candidate.label()),
                    Instant::now(),
                ));
                spawn_job(&tx, job_id, move || {
                    let result = muse::auth_use_candidate(&name, &candidate)
                        .map(|_| format!("login {name} OK — chat ready"))
                        .map_err(|e| e.to_string());
                    JobResult::Login(name, result)
                });
            }
            Action::Update => {
                app.job_gen += 1;
                let job_id = app.job_gen;
                app.busy = Some((job_id, "updating origz".into(), Instant::now()));
                let cfg = app.cfg.clone();
                spawn_job(&tx, job_id, move || {
                    let result = run::update(&cfg, false)
                        .map(|_| "origz updated to the latest release".to_string())
                        .map_err(|e| e.to_string());
                    JobResult::Update(result)
                });
            }
            Action::Chat(account, prompt) => {
                app.job_gen += 1;
                let job_id = app.job_gen;
                app.busy = Some((job_id, format!("{account} lagi mikir"), Instant::now()));
                let is_muse = app
                    .cfg
                    .accounts
                    .get(&account)
                    .map(|a| a.provider == "muse")
                    .unwrap_or(false);
                let cfg = app.cfg.clone();
                let thread = app.active_thread.clone();
                spawn_job(&tx, job_id, move || {
                    if is_muse {
                        match muse::send_wait(&account, &prompt, thread.as_deref(), 180) {
                            Ok(result) => JobResult::Chat(
                                account,
                                Ok(result["reply"]["text"]
                                    .as_str()
                                    .map(str::to_string)
                                    .unwrap_or_else(|| {
                                        result["note"].as_str().unwrap_or("(no reply)").to_string()
                                    })),
                            ),
                            Err(e) => JobResult::Chat(account, Err(e.to_string())),
                        }
                    } else {
                        match run::exec_capture(&cfg, &account, &prompt, false) {
                            Ok(out) => {
                                let mut text =
                                    String::from_utf8_lossy(&out.stdout).trim().to_string();
                                if text.is_empty() {
                                    text = String::from_utf8_lossy(&out.stderr).trim().to_string();
                                }
                                if text.is_empty() {
                                    text = format!("(exit {})", out.status.code().unwrap_or(1));
                                }
                                JobResult::Chat(account, Ok(text))
                            }
                            Err(e) => JobResult::Chat(account, Err(e.to_string())),
                        }
                    }
                });
            }
            Action::LoadThreads(account) => {
                app.job_gen += 1;
                let job_id = app.job_gen;
                app.busy = Some((job_id, "loading chats".into(), Instant::now()));
                spawn_job(&tx, job_id, move || {
                    JobResult::Threads(muse::threads(&account).map_err(|e| e.to_string()))
                });
            }
            Action::OpenThread(account, thread) => {
                app.active_thread = thread.clone();
                app.view = View::Chat;
                app.job_gen += 1;
                let job_id = app.job_gen;
                app.busy = Some((job_id, "loading thread".into(), Instant::now()));
                spawn_job(&tx, job_id, move || {
                    JobResult::OpenThread(
                        muse::history_lines(&account, thread.as_deref(), 30)
                            .map_err(|e| e.to_string()),
                    )
                });
            }
            Action::NewSideChat(account) => {
                app.view = View::Chat;
                let title = if app.chat_input.trim().is_empty() {
                    None
                } else {
                    Some(app.chat_input.trim().to_string())
                };
                app.chat_input.clear();
                app.job_gen += 1;
                let job_id = app.job_gen;
                app.busy = Some((job_id, "new side chat".into(), Instant::now()));
                spawn_job(&tx, job_id, move || {
                    let result =
                        muse::start_session(&account, title.as_deref()).map_err(|e| e.to_string());
                    JobResult::NewSideChat(account, result)
                });
            }
            Action::FetchPanel(account, kind) => {
                app.panel_title = kind.clone();
                app.panel_lines = vec!["loading…".into()];
                app.view = View::Panel;
                app.job_gen += 1;
                let job_id = app.job_gen;
                app.busy = Some((job_id, format!("loading {kind}"), Instant::now()));
                spawn_job(&tx, job_id, move || {
                    let result = muse::panel_lines(&account, &kind).map_err(|e| e.to_string());
                    JobResult::Panel(kind, result)
                });
            }
            Action::Copy(text) => {
                app.status = copy_osc52(&text);
            }
            Action::Resume(entry) => {
                suspend(terminal)?;
                let code = crate::resume_entry(&app.cfg, &entry);
                resume(terminal)?;
                app.refresh();
                app.status = match code {
                    Ok(c) => format!("session resumed via {} ({c})", entry.account),
                    Err(e) => format!("resume: {e}"),
                };
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::backend::TestBackend;

    #[test]
    fn renders_dashboard_with_accounts() {
        let mut cfg = Config {
            default: Some("muse-office".into()),
            ..Default::default()
        };
        for (name, provider) in [("muse-office", "muse"), ("claude-main", "claude")] {
            cfg.accounts.insert(
                name.into(),
                crate::store::Account {
                    provider: provider.into(),
                    runtime: "wrap".into(),
                    dir: None,
                    env: Default::default(),
                },
            );
        }
        let mut app = App::new(cfg);
        app.view = View::Dashboard;
        let backend = TestBackend::new(120, 32);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal.draw(|f| draw(f, &mut app)).unwrap();
        let text: String = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|c| c.symbol())
            .collect();
        assert!(text.contains("origz"), "{text}");
        assert!(text.contains("muse-office"), "{text}");
        assert!(text.contains("Dashboard"), "{text}");
        assert!(text.contains("claude-main"), "{text}");
    }

    #[test]
    fn filter_and_navigation() {
        let mut cfg = Config::default();
        for (name, provider) in [("muse-office", "muse"), ("claude-main", "claude")] {
            cfg.accounts.insert(
                name.into(),
                crate::store::Account {
                    provider: provider.into(),
                    runtime: "wrap".into(),
                    dir: None,
                    env: Default::default(),
                },
            );
        }
        let mut app = App::new(cfg);
        app.view = View::Accounts;
        app.on_key(KeyCode::Char('/'), KeyModifiers::NONE);
        for c in "muse".chars() {
            app.on_key(KeyCode::Char(c), KeyModifiers::NONE);
        }
        assert_eq!(app.accounts, vec!["muse-office".to_string()]);
    }
}
