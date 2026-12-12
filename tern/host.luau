--!strict
-- Blocks. `memory-wiki.entry` shows one entry: its text, trust, links both
-- ways and frontmatter, with Verify and Deprecate. `memory-wiki.review` lists
-- drafts and stale entries to verify or open. `memory-wiki.search` provides
-- ranked live search with type scopes and an entry preview. All three read
-- the default space only: agents (Carly included) can read a block's surface,
-- and private entries must not reach them. Verify and Deprecate run with
-- MEMORY_WIKI_HUMAN_CONFIRMED=1: the click of the person at the window stands
-- in for the terminal confirmation `wiki verify` asks for.

local wiki = require("./wiki")
local search = require("./search")
local ui = tern.ui

type Info = wiki.Info
type SearchHit = wiki.SearchHit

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

-- Search --------------------------------------------------------------------

local SEARCH_DEBOUNCE_MS = 120
local PREVIEW_DEBOUNCE_MS = 100
local MAX_VISIBLE_MATCHES = 250
local PAGE_STEP = 10

type SearchState = {
	pick: boolean,
	entries: { Info }?,
	err: string?,
	query: string,
	-- 1-based byte offset in `query` (from 1 to #query + 1).
	cursor: number,
	scope: string,
	selected: string?,
	manualSelect: boolean,
	matches: { search.RankedMatch },
	scopes: { search.ScopeSpec },
	totalMatches: number,
	remoteQuery: string,
	remoteHits: { [string]: SearchHit }?,
	searching: boolean,
	searchTimer: TimerHandle?,
	previews: { [string]: Entry },
	previewErr: { [string]: string },
	previewLoading: string?,
	previewTimer: TimerHandle?,
	listSerial: number,
	searchSerial: number,
	previewSerial: number,
	closed: boolean,
}

local function isPaneAlive(pane: number): boolean
	for _, p in tern.pane.list() do
		if p.pane == pane then
			return true
		end
	end
	return false
end

local function stopSearchTimers(state: SearchState)
	if state.searchTimer then
		state.searchTimer:cancel()
		state.searchTimer = nil
	end
	if state.previewTimer then
		state.previewTimer:cancel()
		state.previewTimer = nil
	end
end

local function findSelectedMatch(state: SearchState): (search.RankedMatch?, number?)
	local sel = state.selected
	if not sel then
		return nil, nil
	end
	for i, match in state.matches do
		if match.entry.id == sel then
			return match, i
		end
	end
	return nil, nil
end

local function schedulePreview(state: SearchState, cx: BlockCx)
	if state.previewTimer then
		state.previewTimer:cancel()
		state.previewTimer = nil
	end
	local id = state.selected
	if not id or state.previews[id] or state.previewErr[id] then
		state.previewLoading = nil
		return
	end
	state.previewSerial += 1
	local serial = state.previewSerial
	state.previewLoading = id
	state.previewTimer = tern.timer(PREVIEW_DEBOUNCE_MS, function()
		state.previewTimer = nil
		if state.closed or serial ~= state.previewSerial or not isPaneAlive(cx.pane) then
			return
		end
		wiki.run({ "show", "--json", "--", id }, { timeout_ms = READ_MS, json = true }, function(value, err)
			if state.closed or not isPaneAlive(cx.pane) then
				return
			end
			if err then
				state.previewErr[id] = err
			else
				state.previews[id] = value :: Entry
			end
			if state.previewLoading == id then
				state.previewLoading = nil
			end
			if state.selected == id then
				cx:render()
			end
		end)
	end)
end

local function recomputeSearch(state: SearchState, cx: BlockCx, resetSelection: boolean)
	local entries = state.entries
	if not entries then
		state.matches = {}
		state.scopes = {}
		state.totalMatches = 0
		state.selected = nil
		return
	end
	local textQuery = search.parseQuery(state.query).text
	local remoteHits = if textQuery ~= "" and state.remoteQuery == textQuery then state.remoteHits else nil
	local ranked = search.rankEntries(entries, state.query, remoteHits, state.scope)
	state.matches = ranked.matches
	state.totalMatches = ranked.totalMatches
	state.scopes = search.buildScopes(entries, ranked.scopeCounts, ranked.totalMatches)

	local prevSelected = state.selected
	if #state.matches == 0 then
		state.selected = nil
	elseif resetSelection or not prevSelected or not state.manualSelect then
		state.selected = state.matches[1].entry.id
	else
		local kept = false
		for _, match in state.matches do
			if match.entry.id == prevSelected then
				kept = true
				break
			end
		end
		if not kept then
			state.selected = state.matches[1].entry.id
		end
	end
	if state.selected ~= prevSelected or (state.selected and not state.previews[state.selected] and state.previewLoading ~= state.selected) then
		schedulePreview(state, cx)
	end
end

local function scheduleRemoteSearch(state: SearchState, cx: BlockCx)
	if state.searchTimer then
		state.searchTimer:cancel()
		state.searchTimer = nil
	end
	local textQuery = search.parseQuery(state.query).text
	if textQuery == "" then
		state.searchSerial += 1
		state.remoteQuery = ""
		state.remoteHits = nil
		state.searching = false
		return
	end
	if state.remoteQuery == textQuery and state.remoteHits ~= nil then
		state.searching = false
		return
	end
	state.searching = true
	state.searchSerial += 1
	local serial = state.searchSerial
	state.searchTimer = tern.timer(SEARCH_DEBOUNCE_MS, function()
		state.searchTimer = nil
		if state.closed or serial ~= state.searchSerial or not isPaneAlive(cx.pane) then
			return
		end
		wiki.run({ "search", "--json", "--limit", "50", "--", textQuery }, { timeout_ms = READ_MS, json = true }, function(value, err)
			if state.closed or serial ~= state.searchSerial or not isPaneAlive(cx.pane) then
				return
			end
			state.searching = false
			if not err and type(value) == "table" then
				local hitsMap: { [string]: SearchHit } = {}
				for _, hit in value :: { SearchHit } do
					hitsMap[hit.id] = hit
				end
				state.remoteQuery = textQuery
				state.remoteHits = hitsMap
				recomputeSearch(state, cx, false)
			end
			cx:render()
		end)
	end)
end

local function loadSearchCatalog(state: SearchState, cx: BlockCx)
	state.listSerial += 1
	local serial = state.listSerial
	state.err = nil
	wiki.run({ "list", "--json" }, { timeout_ms = READ_MS, json = true }, function(value, err)
		if state.closed or serial ~= state.listSerial or not isPaneAlive(cx.pane) then
			return
		end
		if err then
			state.entries = nil
			state.err = err
		else
			state.entries = value :: { Info }
			state.err = nil
			recomputeSearch(state, cx, true)
			if wiki.trim(state.query) ~= "" then
				scheduleRemoteSearch(state, cx)
			end
		end
		cx:render()
	end)
end

local function setQuery(state: SearchState, cx: BlockCx, nextQuery: string, nextCursor: number)
	state.query = nextQuery
	state.cursor = math.min(math.max(nextCursor, 1), #nextQuery + 1)
	state.manualSelect = false
	recomputeSearch(state, cx, true)
	scheduleRemoteSearch(state, cx)
end

local function moveSelection(state: SearchState, cx: BlockCx, delta: number): boolean
	local total = math.min(#state.matches, MAX_VISIBLE_MATCHES)
	if total == 0 then
		return false
	end
	local _, idx = findSelectedMatch(state)
	local current = idx or 1
	local target = math.min(math.max(current + delta, 1), total)
	local nextId = state.matches[target].entry.id
	if nextId == state.selected then
		return false
	end
	state.selected = nextId
	state.manualSelect = true
	schedulePreview(state, cx)
	return true
end

local function cycleScope(state: SearchState, cx: BlockCx, step: number): boolean
	if #state.scopes <= 1 then
		return false
	end
	local idx = 1
	for i, s in state.scopes do
		if s.id == state.scope then
			idx = i
			break
		end
	end
	local nextIdx = ((idx - 1 + step) % #state.scopes) + 1
	local nextScope = state.scopes[nextIdx].id
	if nextScope == state.scope then
		return false
	end
	state.scope = nextScope
	recomputeSearch(state, cx, false)
	return true
end

local function closeSearch(state: SearchState, cx: BlockCx)
	state.closed = true
	stopSearchTimers(state)
	cx:exit(0)
end

local function openSelected(state: SearchState, cx: BlockCx, asFile: boolean, windowKey: string?)
	local match = findSelectedMatch(state)
	if not match then
		return
	end
	local target = if asFile then match.entry.path .. ":1" else match.entry.path
	local opts = if windowKey then { window = windowKey } else nil
	if state.pick then
		state.closed = true
		stopSearchTimers(state)
		cx:exit(0)
		cx:open(target, opts)
	else
		cx:open(target, opts)
	end
end

local function rowDetail(match: search.RankedMatch): string
	local entry = match.entry
	local parts: { string } = {}
	local showAlias = match.matchedAlias ~= nil and #match.hits == 0
	if showAlias and match.matchedAlias then
		table.insert(parts, "alias: " .. match.matchedAlias)
	end
	if match.snippet and match.snippet ~= "" and match.snippet ~= entry.description then
		table.insert(parts, match.snippet)
	elseif entry.description ~= "" then
		table.insert(parts, entry.description)
	elseif #entry.aliases > 0 and not showAlias then
		table.insert(parts, table.concat(entry.aliases, ", "))
	end
	if #parts == 0 then
		return entry.id
	end
	return table.concat(parts, " · ")
end

local function rowBadges(entry: Info): { { [string]: any } }?
	local badges: { { [string]: any } } = {}
	if entry.status == "draft" or entry.status == "deprecated" then
		table.insert(badges, { text = entry.status, tone = statusTone(entry.status) })
	end
	local stale = staleText(entry.stale)
	if stale then
		table.insert(badges, { text = stale, tone = "warning" })
	end
	return if #badges > 0 then badges else nil
end

local function searchPreview(state: SearchState): { Node }
	local match = findSelectedMatch(state)
	if not match then
		return {}
	end
	local entry = match.entry
	local badges: { Node } = {
		ui.badge(entry.status, statusTone(entry.status)),
		ui.badge(entry.tier, tierTone(entry.tier)),
	}
	local stale = staleText(entry.stale)
	if stale then
		table.insert(badges, ui.badge(stale, "warning"))
	end
	local head: { Node } = { ui.row(badges) }
	if entry.description ~= "" then
		table.insert(head, ui.text(entry.description))
	end
	if #entry.aliases > 0 then
		table.insert(head, ui.text({ ui.span("Aliases: ", "muted"), ui.span(table.concat(entry.aliases, ", ")) }))
	end
	local tags = entry.tags
	if tags and #tags > 0 then
		table.insert(head, ui.text({ ui.span("Tags: ", "muted"), ui.span(table.concat(tags, ", "), "mono muted") }))
	end

	local children: { Node } = {
		ui.card(entry.title, head, {
			meta = { ui.span(entry.type, "muted"), ui.span(" " .. entry.id, "mono muted") },
		}),
	}
	local full = state.previews[entry.id]
	local perr = state.previewErr[entry.id]
	if full then
		table.insert(children, ui.md(linkBody(full), { run = false }))
	elseif perr then
		table.insert(children, ui.text({ ui.span(perr, "error") }))
	else
		if match.snippet and match.snippet ~= "" and match.snippet ~= entry.description then
			table.insert(children, ui.text({ ui.span(match.snippet, "muted") }))
		end
		table.insert(children, ui.text({ ui.span("Loading entry…", "muted") }))
	end
	return children
end

local searchBlock: BlockDef<SearchState> = {
	font = "sans",

	init = function(cx, args, saved)
		local pick = args[1] == "pick"
		local initialQuery = if type(saved) == "table" and type(saved.query) == "string" then saved.query else ""
		local initialScope = if type(saved) == "table" and type(saved.scope) == "string" then saved.scope else "all"
		local state: SearchState = {
			pick = pick,
			entries = nil,
			err = nil,
			query = initialQuery,
			cursor = #initialQuery + 1,
			scope = initialScope,
			selected = nil,
			manualSelect = false,
			matches = {},
			scopes = {},
			totalMatches = 0,
			remoteQuery = "",
			remoteHits = nil,
			searching = false,
			searchTimer = nil,
			previews = {},
			previewErr = {},
			previewLoading = nil,
			previewTimer = nil,
			listSerial = 0,
			searchSerial = 0,
			previewSerial = 0,
			closed = false,
		}
		loadSearchCatalog(state, cx)
		return state
	end,

	title = function(state)
		local trimmed = wiki.trim(state.query)
		return if trimmed ~= "" then "Wiki: " .. trimmed else "Wiki search"
	end,

	view = function(state, _cx)
		local pickerState = if state.err then "error" elseif state.entries == nil then "loading" else "ready"
		local visibleCount = math.min(#state.matches, MAX_VISIBLE_MATCHES)
		local items: { { [string]: any } } = table.create(visibleCount)
		local order: { string } = table.create(visibleCount)
		local hits: { [string]: { search.HitRange } } = {}
		local hasHits = false

		for i = 1, visibleCount do
			local match = state.matches[i]
			local entry = match.entry
			local tKey = search.typeKey(entry.type)
			items[i] = {
				id = entry.id,
				label = entry.title,
				detail = rowDetail(match),
				icon = search.typeIcon(tKey),
				badges = rowBadges(entry),
				facts = { type = search.typeLabel(tKey) },
				tone = if entry.status == "deprecated" then "muted" else nil,
			}
			order[i] = entry.id
			if #match.hits > 0 then
				hits[entry.id] = match.hits
				hasHits = true
			end
		end

		local hasSelection = findSelectedMatch(state) ~= nil
		local actions: { { [string]: any } } = {
			{ id = "close", label = "Close", keys = { "esc" } },
			{ id = "file", label = "Open file", keys = { "cmd+enter" }, ["end"] = true, disabled = not hasSelection },
			{ id = "open", label = "Open", keys = { "enter" }, primary = true, disabled = not hasSelection },
		}
		if state.err then
			table.insert(actions, { id = "retry", label = "Retry" })
		end

		local emptyText = if state.entries and #state.entries == 0
			then "No wiki entries yet"
			elseif state.searching then "Searching entry text…"
			else "No matching wiki entries"

		local props: { [string]: any } = {
			key = "search",
			size = "screen",
			layout = "cards",
			density = "snug",
			preview = "side",
			title = "Wiki",
			icon = "search",
			noun = "entries",
			placeholder = "Search titles, aliases, #tags, or text…",
			query = state.query,
			cursor = search.utf16Offset(state.query, state.cursor),
			state = pickerState,
			message = state.err,
			empty = emptyText,
			total = if state.entries then #state.entries else nil,
			scopes = if #state.scopes > 0 then state.scopes else nil,
			scope = state.scope,
			columns = {
				{ id = "type", head = "Type", format = "dim", priority = 50, min = 13 },
			},
			items = items,
			order = order,
			selected = state.selected,
			hits = if hasHits then hits else nil,
			actions = actions,
		}

		return {
			layer = ui.col({
				ui.node("picker", props, searchPreview(state)),
			}),
		}
	end,

	key = function(state, key, cx)
		local name = key.name
		if name == "escape" then
			if state.pick or state.query == "" then
				closeSearch(state, cx)
			else
				setQuery(state, cx, "", 1)
			end
			return true
		elseif name == "enter" then
			openSelected(state, cx, key.meta, nil)
			return true
		elseif name == "up" or (key.ctrl and name == "p") then
			return moveSelection(state, cx, -1)
		elseif name == "down" or (key.ctrl and name == "n") then
			return moveSelection(state, cx, 1)
		elseif name == "page_up" then
			return moveSelection(state, cx, -PAGE_STEP)
		elseif name == "page_down" then
			return moveSelection(state, cx, PAGE_STEP)
		elseif name == "tab" then
			return cycleScope(state, cx, if key.shift then -1 else 1)
		elseif name == "left" then
			local nextCursor = if key.meta
				then 1
				elseif key.alt then search.prevWordByte(state.query, state.cursor)
				else search.prevCharByte(state.query, state.cursor)
			if nextCursor == state.cursor then
				return false
			end
			state.cursor = nextCursor
			return true
		elseif name == "right" then
			local nextCursor = if key.meta
				then #state.query + 1
				elseif key.alt then search.nextWordByte(state.query, state.cursor)
				else search.nextCharByte(state.query, state.cursor)
			if nextCursor == state.cursor then
				return false
			end
			state.cursor = nextCursor
			return true
		elseif name == "home" or (key.ctrl and name == "a") then
			if state.cursor == 1 then
				return false
			end
			state.cursor = 1
			return true
		elseif name == "end" or (key.ctrl and name == "e") then
			local endPos = #state.query + 1
			if state.cursor == endPos then
				return false
			end
			state.cursor = endPos
			return true
		elseif name == "backspace" or (key.ctrl and (name == "w" or name == "u")) then
			if state.cursor <= 1 then
				return false
			end
			local cutStart = if key.meta or (key.ctrl and name == "u")
				then 1
				elseif key.alt or (key.ctrl and name == "w") then search.prevWordByte(state.query, state.cursor)
				else search.prevCharByte(state.query, state.cursor)
			local nextQuery = string.sub(state.query, 1, cutStart - 1) .. string.sub(state.query, state.cursor)
			setQuery(state, cx, nextQuery, cutStart)
			return true
		elseif name == "delete" then
			if state.cursor > #state.query then
				return false
			end
			local cutEnd = search.nextCharByte(state.query, state.cursor)
			local nextQuery = string.sub(state.query, 1, state.cursor - 1) .. string.sub(state.query, cutEnd)
			setQuery(state, cx, nextQuery, state.cursor)
			return true
		elseif name == "paste" and type(key.text) == "string" then
			local pasted = key.text:gsub("[\r\n]+", " ")
			if pasted == "" then
				return false
			end
			local nextQuery = string.sub(state.query, 1, state.cursor - 1) .. pasted .. string.sub(state.query, state.cursor)
			setQuery(state, cx, nextQuery, state.cursor + #pasted)
			return true
		elseif type(key.text) == "string" and key.text ~= "" and not key.ctrl and not key.meta and not key.alt then
			local text = key.text
			local nextQuery = string.sub(state.query, 1, state.cursor - 1) .. text .. string.sub(state.query, state.cursor)
			setQuery(state, cx, nextQuery, state.cursor + #text)
			return true
		end
		return false
	end,

	event = function(state, ev, cx)
		local windowKey = if type(ev.window) == "string" then ev.window else nil
		if ev.ev == "select" and type(ev.item) == "string" then
			if ev.item ~= state.selected then
				state.selected = ev.item
				state.manualSelect = true
				schedulePreview(state, cx)
			end
		elseif ev.ev == "activate" and type(ev.item) == "string" then
			state.selected = ev.item
			openSelected(state, cx, false, windowKey)
		elseif ev.ev == "action" then
			if ev.act == "scope" and type(ev.value) == "string" then
				state.scope = ev.value
				recomputeSearch(state, cx, false)
			elseif ev.act == "open" then
				openSelected(state, cx, false, windowKey)
			elseif ev.act == "file" then
				openSelected(state, cx, true, windowKey)
			elseif ev.act == "clear" then
				setQuery(state, cx, "", 1)
			elseif ev.act == "retry" then
				loadSearchCatalog(state, cx)
			elseif ev.act == "close" then
				closeSearch(state, cx)
			end
		end
	end,

	save = function(state)
		if state.pick then
			return nil
		end
		return { query = state.query, scope = state.scope }
	end,
}

tern.block.define("search", searchBlock)
