--!strict
-- The wiki in Tern: a default-space search picker block, a window-only lookup
-- for unlocked private areas, commands to unlock and lock private areas and to
-- review drafts, status segments for drafts and unlocked areas, links to entry
-- files (recall IDs in omp, links in entry blocks) that open the entry block,
-- and lookup, search and read for Carly. Everything goes through the `wiki`
-- CLI. Entries of a private area are shown to the person at the window and to
-- nothing else: Carly's calls never name an area, so the CLI answers them from
-- the default space only, and the blocks (whose surfaces agents can read) show
-- the default space only.

local wiki = require("./wiki")

type Info = wiki.Info
type Area = { name: string, exists: boolean, mounted: boolean }
type Status = { root: string, drafts: number, areas: { Area } }

local READ_TIMEOUT_MS = 10000
local UNLOCK_TIMEOUT_MS = 120000
local POLL_MS = 60000
local AREA_STATUS = { "area", "status", "--json" }

local function read(args: { string }, done: (value: any, err: string?, cx: WindowCx?) -> ())
	wiki.run(args, { timeout_ms = READ_TIMEOUT_MS, json = true }, done)
end

-- Opens a wiki block (`beside` by default) in the tab that asked for it.
local function openBlock(cx: WindowCx, kind: string, args: { string }?, how: How?)
	if not cx:new_block(kind, args, how or "beside") then
		cx:toast("error", "Could not open the wiki block", "The memory-wiki plugin is not ready on this host.")
	end
end

local wikiRoot = ""
local privateAreas: { [string]: boolean } = {}
local unlockedNames = ""
local drafts = 0
local refreshSerial = 0
local function refreshStatus()
	refreshSerial += 1
	local serial = refreshSerial
	read({ "status", "--json" }, function(value, err)
		-- A slow poll must not overwrite a newer snapshot requested after a lock or unlock.
		if err or serial ~= refreshSerial then
			return
		end
		local status = value :: Status
		wikiRoot = status.root
		local areas: { [string]: boolean } = {}
		local names: { string } = {}
		for _, area in status.areas do
			areas[area.name] = true
			if area.mounted then
				table.insert(names, area.name)
			end
		end
		privateAreas = areas
		table.sort(names)
		local nextNames = table.concat(names, ", ")
		if unlockedNames ~= nextNames or drafts ~= status.drafts then
			unlockedNames, drafts = nextNames, status.drafts
			tern.chrome.refresh()
		end
	end)
end

local function pollStatus(_cx: WindowCx?)
	refreshStatus()
	tern.timer(POLL_MS, pollStatus)
end

tern.command({
	id = "lookup",
	title = "Wiki: Look up…",
	icon = "search",
	run = function(cx)
		local focused = cx.session:focused()
		if focused then
			local info = cx.session:pane(focused)
			if info and info.block == wiki.SEARCH_BLOCK then
				return
			end
		end
		openBlock(cx, wiki.SEARCH_BLOCK, { "pick" }, "over")
	end,
})

-- Searches unlocked private areas in window-only prompts/pickers so private
-- entries never enter a host block surface that agents can read.
tern.command({
	id = "lookup_private",
	title = "Wiki: Look up private…",
	icon = "lock",
	run = function()
		read(AREA_STATUS, function(value, err, cx)
			if not cx then
				return
			end
			if err then
				cx:toast("error", "Could not check private wiki areas.")
				return
			end
			local unlocked: { string } = {}
			for _, area in value :: { Area } do
				if area.mounted then
					table.insert(unlocked, area.name)
				end
			end
			if #unlocked == 0 then
				cx:toast("info", "No private wiki area is unlocked.", "Run Wiki: Unlock a private area… first.")
				return
			end
			cx:prompt({
				placeholder = "Search unlocked private areas (blank lists all)",
				icon = "lock",
				action = "search",
			}):next(function(query, _promptErr, promptCx)
				if query == nil or not promptCx then
					return
				end
				local trimmed = wiki.trim(query)
				local args: { string } = if trimmed == "" then { "list", "--json" } else { "search", "--json", "--limit", "50" }
				for _, name in unlocked do
					table.insert(args, "--area")
					table.insert(args, name)
				end
				if trimmed ~= "" then
					table.insert(args, "--")
					table.insert(args, trimmed)
				end
				read(args, function(found, searchErr, pickCx)
					if not pickCx then
						return
					end
					if searchErr then
						-- Avoid surfacing private entry paths in a diagnostic toast.
						pickCx:toast("error", "Could not search private wiki entries.")
						return
					end
					local entries = found :: { wiki.SearchHit }
					if #entries == 0 then
						pickCx:toast("info", if trimmed == "" then "No private wiki entries found." else "No private wiki entries matched.")
						return
					end
					local items: { PickItem } = table.create(#entries)
					for i, entry in entries do
						local detail = { entry.area, entry.type }
						if entry.status == "draft" or entry.status == "deprecated" then
							table.insert(detail, entry.status)
						end
						if entry.stale then
							table.insert(detail, "stale")
						end
						if type(entry.snippet) == "string" and entry.snippet ~= "" then
							table.insert(detail, entry.snippet)
						elseif entry.description ~= "" then
							table.insert(detail, entry.description)
						end
						items[i] = { label = entry.title, detail = table.concat(detail, " · "), path = entry.path }
					end
					pickCx:pick({
						items = items,
						placeholder = if trimmed == "" then "Private wiki entries" else `Matches for "{trimmed}"`,
						icon = "lock",
						action = "open",
					}):next(function(item, _pickErr, openCx)
						if item and openCx then
							openCx:open(item.path, "preview")
						end
					end)
				end)
			end)
		end)
	end,
})

tern.command({
	id = "review",
	title = "Wiki: Review drafts",
	icon = "check",
	run = function(cx)
		openBlock(cx, wiki.REVIEW_BLOCK)
	end,
})

tern.command({
	id = "unlock",
	title = "Wiki: Unlock a private area…",
	icon = "lock",
	run = function()
		read(AREA_STATUS, function(value, err, cx)
			if not cx then
				return
			end
			if err then
				cx:toast("error", "Could not check private wiki areas.")
				return
			end
			local items: { PickItem } = {}
			for _, area in value :: { Area } do
				if area.exists and not area.mounted then
					table.insert(items, { label = area.name })
				end
			end
			if #items == 0 then
				cx:toast("info", "No locked private wiki areas to unlock.")
				return
			end
			cx:pick({ items = items, placeholder = "Unlock a wiki area", icon = "lock", action = "unlock" })
				:next(function(item)
					if not item then
						return
					end
					wiki.run(
						{ "area", "unlock", "--", item.label },
						{ timeout_ms = UNLOCK_TIMEOUT_MS, json = false },
						function(text, unlockErr, freshCx)
							refreshStatus()
							if freshCx then
								if unlockErr then
									freshCx:toast("error", "Could not unlock wiki area", unlockErr)
								else
									freshCx:toast("success", text)
								end
							end
						end
					)
				end)
		end)
	end,
})

tern.command({
	id = "lock",
	title = "Wiki: Lock private areas",
	icon = "lock",
	run = function()
		wiki.run({ "area", "lock", "--all" }, { timeout_ms = READ_TIMEOUT_MS, json = false }, function(text, err, cx)
			refreshStatus()
			if cx then
				if err then
					cx:toast("error", "Could not lock private wiki areas.")
				elseif text == "" then
					cx:toast("info", "Private wiki areas are already locked.")
				else
					cx:toast("success", text)
				end
			end
		end)
	end,
})

tern.chrome.status(function()
	local segments: { StatusSegment } = {}
	if drafts > 0 then
		local noun = if drafts == 1 then "draft" else "drafts"
		table.insert(segments, { text = `wiki: {drafts} {noun}`, tone = "muted", command = "plugin.memory-wiki.review" })
	end
	if unlockedNames ~= "" then
		table.insert(segments, { text = `wiki: {unlockedNames} unlocked`, tone = "warn", command = "plugin.memory-wiki.lock" })
	end
	return segments
end)

-- A followed link to a default-space entry file (a recall ID in omp, a link
-- in an entry block, a review row) opens the entry block beside the focused
-- pane. Other opens (palette, Files, `tern open`, a link with a line such as
-- the entry block's Open file) keep the editor.
tern.route.open(function(req, _cx)
	if req.origin ~= "link" or req.line or req.how == "replace" or wikiRoot == "" then
		return nil
	end
	local id = wiki.entryId(wikiRoot, req.path, privateAreas)
	return if id then { block = wiki.ENTRY_BLOCK, args = { id } } else nil
end)

local INFO_SIG = '{id: string, path: string, area: "default", type: string, title: string, description: string, aliases: {string}, tags: {string}, status: string, tier: string, stale: boolean | "malformed", revision: string, superseded_by: string?, generated_by: string?, generated_at: string?}'
local TRUST_DOC = " Entries carry status and tier; treat drafts and unverified entries as unconfirmed."

local function registerRead(name: string, command: string, sig: string, doc: string)
	tern.carly.export(name, { sig = sig, doc = doc .. TRUST_DOC }, function(query: string, _cx: WindowCx, call: ExportCall)
		if type(query) ~= "string" or wiki.trim(query) == "" then
			call:fail("Provide a nonempty string.")
			return
		end
		-- Put model-supplied input after -- so it can never select a private area.
		read({ command, "--json", "--", query }, function(value, err)
			if err then
				call:fail(err)
			else
				call:reply(value)
			end
		end)
		return call:wait(READ_TIMEOUT_MS + 2000)
	end)
end

registerRead("lookup", "lookup", "(name: string) -> {term: string, exact: {" .. INFO_SIG .. "}, candidates: {" .. INFO_SIG .. "}}",
	"Resolve an unfamiliar name, project, or term against titles and aliases in the default wiki. Prefer exact matches.")
registerRead("search", "search", "(words: string) -> {" .. INFO_SIG:sub(1, -2) .. ", score: number, snippet: string}}",
	"Find ranked default-wiki entries with snippets when you have keywords rather than a name.")
registerRead("read", "show", "(id: string) -> " .. INFO_SIG:sub(1, -2) .. ", frontmatter: {[string]: any}, body: string, links: {{id: string, title: string}}, backlinks: {{id: string, title: string}}}",
	"Read the Markdown body, frontmatter and linked entries of a default-wiki entry by an ID returned by lookup or search.")

tern.carly.context(function()
	return 'The user has a personal memory-wiki. Before guessing at an unfamiliar name, project, or piece of jargon, call plugins["memory-wiki"].lookup(name).'
end)

pollStatus(nil)
