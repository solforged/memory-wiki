--!strict
-- Blocks. `memory-wiki.entry` shows one entry: its text, trust, links both
-- ways and frontmatter, with Verify and Deprecate. `memory-wiki.review` lists
-- drafts and stale entries to verify or open. Both read the default space
-- only: agents (Carly included) can read a block's surface, and private
-- entries must not reach them. Verify and Deprecate run with
-- MEMORY_WIKI_HUMAN_CONFIRMED=1: the click of the person at the window stands
-- in for the terminal confirmation `wiki verify` asks for.

local wiki = require("./wiki")
local ui = tern.ui

type Info = wiki.Info

local READ_MS = 10000
local WRITE_MS = 30000
local CONFIRMED = { MEMORY_WIKI_HUMAN_CONFIRMED = "1" }

type Brief = { id: string, title: string }

-- What `wiki show --json` returns.
type Entry = Info & {
	frontmatter: { [string]: any },
	body: string,
	links: { Brief },
	backlinks: { Brief },
}

local function statusTone(status: string): string
	return if status == "stable" then "success" elseif status == "deprecated" then "error" else "warning"
end

local function tierTone(tier: string): string
	return if tier == "human-reviewed" then "success" elseif tier == "machine-confirmed" then "info" else "warning"
end

local function staleText(stale: boolean | string): string?
	return if stale == true then "stale" elseif stale then "stale_after unreadable" else nil
end

-- Why Verify can't run on `entry`, or nil when it can.
local function verifyBlocked(entry: Info): string?
	if entry.status == "deprecated" then
		return "A deprecated entry can't be verified"
	elseif entry.status == "stable" and entry.tier == "human-reviewed" then
		return "Already verified"
	end
	return nil
end

-- The entry a relative (or root-relative) `.md` link in entry `id`'s body
-- names, as an ID; nil for URLs and other files.
local function linkedId(id: string, target: string): string?
	if target:match("^%a[%w+.-]*:") then
		return nil
	end
	local path = target:gsub("[#?].*$", "")
	if not path:match("%.md$") then
		return nil
	end
	local parts: { string } = {}
	if path:sub(1, 1) ~= "/" then
		for part in (id:match("^(.*)/") or ""):gmatch("[^/]+") do
			table.insert(parts, part)
		end
	end
	for part in path:gmatch("[^/]+") do
		if part == ".." then
			if #parts == 0 then
				return nil
			end
			table.remove(parts)
		elseif part ~= "." then
			table.insert(parts, part)
		end
	end
	return (table.concat(parts, "/"):gsub("%.md$", ""))
end

-- The body with its links to other entries made absolute: as written they are
-- relative to the entry, but Tern resolves a relative link against the block's
-- working directory. The window's `route.open` opens them as entry blocks.
local function linkBody(entry: Entry): string
	local root = entry.path:sub(1, #entry.path - #entry.id - #".md")
	return (entry.body:gsub("%]%(([^)%s]+)%)", function(target: string): string
		local to = linkedId(entry.id, target)
		return "](" .. (if to then root .. to .. ".md" else target) .. ")"
	end))
end

-- Verify or deprecate `id` as the person at the window; `done` gets the error, if any.
local function confirm(args: { string }, cx: BlockCx, done: (err: string?) -> ())
	wiki.run(args, { timeout_ms = WRITE_MS, json = false, env = CONFIRMED }, function(text, err)
		if err then
			cx:toast("error", "The wiki refused the change", err)
		else
			cx:toast("success", text)
		end
		done(err)
	end)
end

-- Entry ---------------------------------------------------------------------

type EntryState = {
	id: string?,
	entry: Entry?,
	err: string?,
	-- The action running, "verify" or "deprecate".
	busy: string?,
	-- Deprecate was clicked once and waits for its confirmation.
	armed: boolean,
	-- Entries left by following links, for Back.
	back: { string },
	-- Bumped by each load so only the newest answer lands.
	serial: number,
}

local function load(state: EntryState, cx: BlockCx)
	local id = state.id
	if not id then
		return
	end
	state.serial += 1
	local serial = state.serial
	state.armed = false
	wiki.run({ "show", "--json", "--", id }, { timeout_ms = READ_MS, json = true }, function(value, err)
		if serial ~= state.serial then
			return
		end
		state.entry, state.err = if err then nil else value :: Entry, err
		cx:render()
	end)
end

local function linkList(briefs: { Brief }): { Node }
	if #briefs == 0 then
		return { ui.text({ ui.span("None", "muted") }) }
	end
	local nodes: { Node } = table.create(#briefs)
	for i, brief in briefs do
		nodes[i] = ui.button(brief.title, {
			variant = "quiet",
			size = "sm",
			title = brief.id,
			actions = { click = "go=" .. brief.id },
		})
	end
	return nodes
end

local function frontmatterRows(fm: { [string]: any }): { { Spans } }
	local keys: { string } = {}
	for key in fm do
		table.insert(keys, key)
	end
	table.sort(keys)
	local rows: { { Spans } } = table.create(#keys)
	for i, key in keys do
		local value = fm[key]
		rows[i] = { key, ui.span(if type(value) == "table" then tern.json.encode(value) else tostring(value), "mono") }
	end
	return rows
end

local function entryDock(state: EntryState, entry: Entry): Node
	local working: (boolean | string) = if state.busy then "Working…" else false
	local blocked = verifyBlocked(entry)
	local buttons: { Node } = {}
	if #state.back > 0 then
		table.insert(buttons, ui.button("Back", { size = "sm", disabled = working, actions = { click = "back" } }))
	end
	table.insert(buttons, ui.button("Verify", {
		variant = "primary",
		size = "sm",
		title = "Record that you confirmed this entry",
		busy = state.busy == "verify",
		disabled = blocked or working,
		actions = { click = "verify" },
	}))
	if entry.status ~= "deprecated" then
		table.insert(buttons, ui.button(if state.armed then "Confirm deprecate" else "Deprecate", {
			variant = "danger",
			size = "sm",
			busy = state.busy == "deprecate",
			disabled = working,
			actions = { click = "deprecate" },
		}))
		if state.armed then
			table.insert(buttons, ui.button("Cancel", { size = "sm", actions = { click = "cancel" } }))
		end
	end
	table.insert(buttons, ui.button("Open file", { size = "sm", actions = { click = "file" } }))
	table.insert(buttons, ui.button("Refresh", { size = "sm", disabled = working, actions = { click = "refresh" } }))
	return ui.col({ ui.row(buttons) })
end

local entryBlock: BlockDef<EntryState> = {
	font = "sans",

	init = function(cx, args, saved)
		local id = if type(saved) == "table" and type(saved.id) == "string" then saved.id else args[1]
		local state: EntryState = { id = id, armed = false, back = {}, serial = 0 }
		load(state, cx)
		return state
	end,

	title = function(state)
		return if state.entry then "Wiki: " .. state.entry.title else "Wiki entry"
	end,

	view = function(state, _cx)
		local entry = state.entry
		if not state.id then
			return { main = ui.col({ ui.text({ ui.span("Open an entry from Wiki: Look up… or a recall link.", "muted") }) }) }
		elseif not entry then
			return {
				main = ui.col({
					if state.err
						then ui.text({ ui.span(state.err, "error") })
						else ui.progress(nil, "Loading " .. state.id),
				}),
			}
		end
		local badges: { Node } = { ui.badge(entry.status, statusTone(entry.status)), ui.badge(entry.tier, tierTone(entry.tier)) }
		local stale = staleText(entry.stale)
		if stale then
			table.insert(badges, ui.badge(stale, "warning"))
		end
		local head: { Node } = { ui.row(badges) }
		if entry.description ~= "" then
			table.insert(head, ui.text(entry.description))
		end
		return {
			main = ui.col({
				ui.card(entry.title, head, { meta = { ui.span(entry.type, "muted"), ui.span(" " .. entry.id, "mono muted") } }),
				ui.md(linkBody(entry), { run = false }),
				ui.section(`Links ({#entry.links})`, linkList(entry.links)),
				ui.section(`Linked from ({#entry.backlinks})`, linkList(entry.backlinks)),
				ui.section("Frontmatter", { ui.kv(frontmatterRows(entry.frontmatter)) }),
			}),
			dock = entryDock(state, entry),
		}
	end,

	event = function(state, ev, cx)
		if ev.ev ~= "action" or state.busy then
			return
		end
		local id, entry = state.id, state.entry
		if ev.act == "go" and type(ev.value) == "string" and id then
			table.insert(state.back, id)
			state.id, state.entry, state.err = ev.value, nil, nil
			load(state, cx)
		elseif ev.act == "back" and #state.back > 0 then
			state.id, state.entry, state.err = table.remove(state.back), nil, nil
			load(state, cx)
		elseif ev.act == "refresh" then
			load(state, cx)
		elseif ev.act == "cancel" then
			state.armed = false
		elseif ev.act == "file" and entry then
			-- With a line, the window's route.open leaves the file to the editor.
			cx:open(entry.path .. ":1")
		elseif ev.act == "verify" and id and entry and not verifyBlocked(entry) then
			state.busy, state.armed = "verify", false
			confirm({ "verify", "--area", "default", "--", id }, cx, function()
				state.busy = nil
				load(state, cx)
			end)
		elseif ev.act == "deprecate" and id and entry then
			if not state.armed then
				state.armed = true
				return
			end
			state.busy, state.armed = "deprecate", false
			confirm({ "deprecate", "--", id }, cx, function()
				state.busy = nil
				load(state, cx)
			end)
		end
	end,

	save = function(state)
		return { id = state.id }
	end,
}

tern.block.define("entry", entryBlock)

-- Review --------------------------------------------------------------------

type ReviewState = {
	rows: { Info }?,
	err: string?,
	-- Entries being verified.
	busy: { [string]: boolean },
	selected: string?,
	serial: number,
}

local REVIEW_COLS: { Col } = {
	{ id = "title", head = "Entry", grow = 1 },
	{ id = "type", head = "Type", priority = -1 },
	{ id = "updated", head = "Updated", priority = -1 },
	{ id = "status", head = "Status" },
	{ id = "tier", head = "Trust", priority = -1 },
	{ id = "open", head = "", align = "end" },
	{ id = "verify", head = "", align = "end" },
}

local function updatedText(info: Info): string
	local by = info.generated_by
	if by then
		by = by:gsub("^memory%-wiki%-dream/", "dream/")
	end
	local date = if info.generated_at then info.generated_at:sub(1, 10) else nil
	if by and date then
		return `{by} · {date}`
	elseif by then
		return by
	elseif date then
		return date
	end
	return "—"
end

local function loadReview(state: ReviewState, cx: BlockCx)
	state.serial += 1
	local serial = state.serial
	wiki.run({ "list", "--json" }, { timeout_ms = READ_MS, json = true }, function(value, err)
		if serial ~= state.serial then
			return
		end
		state.err = err
		if not err then
			local rows: { Info } = {}
			for _, info in value :: { Info } do
				if info.status == "draft" or info.stale then
					table.insert(rows, info)
				end
			end
			-- Drafts newest-first, then stale entries by title.
			table.sort(rows, function(a, b)
				local ad, bd = a.status == "draft", b.status == "draft"
				if ad ~= bd then
					return ad
				end
				if ad then
					local at, bt = a.generated_at or "", b.generated_at or ""
					if at ~= bt then
						return at > bt
					end
				end
				return a.title:lower() < b.title:lower()
			end)
			state.rows = rows
		end
		cx:render()
	end)
end

local function counts(rows: { Info }): (number, number)
	local drafts, stale = 0, 0
	for _, info in rows do
		if info.status == "draft" then
			drafts += 1
		end
		if info.stale then
			stale += 1
		end
	end
	return drafts, stale
end

local function reviewRow(state: ReviewState, info: Info): TableRow
	local status = info.status
	local stale = staleText(info.stale)
	if stale then
		status ..= " · " .. stale
	end
	local verify: Cell = ""
	if info.status == "draft" then
		verify = {
			button = {
				text = "Verify",
				act = "verify",
				variant = "primary",
				disabled = if state.busy[info.id] then "Working…" else false,
			},
		}
	end
	return {
		id = info.id,
		title = if info.description ~= "" then info.description else nil,
		cells = {
			{ ui.span(info.title), ui.span("  " .. info.id, "mono muted") },
			info.type,
			{ ui.span(updatedText(info), "muted") },
			{ badge = { text = status, tone = if info.status == "draft" or stale then "warning" else statusTone(info.status) } },
			{ badge = { text = info.tier, tone = tierTone(info.tier) } },
			{ button = { text = "Open", act = "open" } },
			verify,
		},
	}
end

local reviewBlock: BlockDef<ReviewState> = {
	font = "sans",

	init = function(cx, _args, _saved)
		local state: ReviewState = { busy = {}, serial = 0 }
		loadReview(state, cx)
		return state
	end,

	title = function(state)
		if not state.rows then
			return "Wiki review"
		end
		local drafts = counts(state.rows)
		return `Wiki review ({drafts} drafts)`
	end,

	view = function(state, _cx)
		local rows = state.rows
		if not rows then
			return {
				main = ui.col({
					if state.err
						then ui.text({ ui.span(state.err, "error") })
						else ui.progress(nil, "Loading drafts"),
				}),
			}
		end
		local drafts, stale = counts(rows)
		local tableRows: { TableRow } = table.create(#rows)
		for i, info in rows do
			tableRows[i] = reviewRow(state, info)
		end
		local main: { Node } = {
			ui.stats({
				{ label = "Drafts", value = tostring(drafts), tone = if drafts > 0 then "warning" else nil },
				{ label = "Stale", value = tostring(stale), tone = if stale > 0 then "warning" else nil },
			}),
			ui.table(REVIEW_COLS, tableRows, {
				selectable = true,
				selected = state.selected,
				empty = "No drafts or stale entries",
			}),
		}
		if state.err then
			table.insert(main, 1, ui.text({ ui.span(state.err, "error") }))
		end
		return {
			main = ui.col(main),
			dock = ui.col({
				ui.row({
					ui.text({ ui.span("Verify records you as having confirmed the entry. Double-click a row to open it.", "muted") }),
					ui.button("Refresh", { size = "sm", actions = { click = "refresh" } }),
				}),
			}),
		}
	end,

	event = function(state, ev, cx)
		local item = ev.item
		if ev.ev == "select" and type(item) == "string" then
			state.selected = item
		elseif (ev.ev == "activate" or (ev.ev == "action" and ev.act == "open")) and type(item) == "string" then
			state.selected = item
			for _, info in state.rows or ({} :: { Info }) do
				if info.id == item then
					cx:open(info.path)
				end
			end
		elseif ev.ev == "action" and ev.act == "verify" and type(item) == "string" and not state.busy[item] then
			state.busy[item] = true
			confirm({ "verify", "--area", "default", "--", item }, cx, function()
				state.busy[item] = nil
				loadReview(state, cx)
			end)
		elseif ev.ev == "action" and ev.act == "refresh" then
			loadReview(state, cx)
		end
	end,
}

tern.block.define("review", reviewBlock)
