--!strict
-- Pure ranking, match highlighting, scope counting, and UTF-8/UTF-16 cursor
-- helpers for the memory-wiki Tern search picker.

local wiki = require("./wiki")

type Info = wiki.Info
type SearchHit = wiki.SearchHit

export type HitRange = { number }

export type RankedMatch = {
	entry: Info,
	score: number,
	matchedAlias: string?,
	snippet: string?,
	hits: { HitRange },
}

export type ScopeSpec = {
	id: string,
	label: string,
	icon: string,
	count: number,
}

export type ParsedQuery = {
	text: string,
	tags: { string },
}

export type RankResult = {
	matches: { RankedMatch },
	scopeCounts: { [string]: number },
	totalMatches: number,
}

local M = {}

local CANONICAL_TYPES = { "synthesis", "concept", "entity", "project", "investigation", "query", "glossary" }

local TYPE_LABELS: { [string]: string } = {
	synthesis = "Synthesis",
	concept = "Concept",
	entity = "Entity",
	project = "Project",
	investigation = "Investigation",
	query = "Query",
	glossary = "Glossary",
}

local TYPE_ICONS: { [string]: string } = {
	all = "search",
	synthesis = "layers",
	concept = "lightbulb",
	entity = "box",
	project = "rocket",
	investigation = "compass",
	query = "help",
	glossary = "list",
}

function M.typeKey(kind: string): string
	return string.lower(wiki.trim(kind))
end

function M.typeLabel(key: string): string
	local known = TYPE_LABELS[key]
	if known then
		return known
	end
	if key == "" then
		return "Other"
	end
	return string.upper(string.sub(key, 1, 1)) .. string.sub(key, 2)
end

function M.typeIcon(key: string): string
	return TYPE_ICONS[key] or "note"
end

-- UTF-8 / UTF-16 helpers ----------------------------------------------------

-- Converts a 1-based byte offset in UTF-8 string `s` (clamped to `1 .. #s + 1`)
-- to a 0-based UTF-16 code unit offset for Tern's picker cursor and `hits`.
function M.utf16Offset(s: string, bytePos: number): number
	local limit = math.min(math.max(bytePos, 1), #s + 1)
	local units = 0
	for pos, cp in utf8.codes(s) do
		if pos >= limit then
			break
		end
		units += if cp > 0xFFFF then 2 else 1
	end
	return units
end

function M.prevCharByte(s: string, bytePos: number): number
	if bytePos <= 1 then
		return 1
	end
	local clamped = math.min(bytePos, #s + 1)
	return utf8.offset(s, -1, clamped) or 1
end

function M.nextCharByte(s: string, bytePos: number): number
	if bytePos > #s then
		return #s + 1
	end
	local clamped = math.max(bytePos, 1)
	return utf8.offset(s, 2, clamped) or (#s + 1)
end

local function isWordByte(b: number?): boolean
	if not b then
		return false
	end
	return (b >= 48 and b <= 57) or (b >= 65 and b <= 90) or (b >= 97 and b <= 122) or b == 95 or b >= 128
end

function M.prevWordByte(s: string, bytePos: number): number
	local pos = math.min(math.max(bytePos, 1), #s + 1)
	while pos > 1 do
		local prev = M.prevCharByte(s, pos)
		if isWordByte(string.byte(s, prev)) then
			break
		end
		pos = prev
	end
	while pos > 1 do
		local prev = M.prevCharByte(s, pos)
		if not isWordByte(string.byte(s, prev)) then
			break
		end
		pos = prev
	end
	return pos
end

function M.nextWordByte(s: string, bytePos: number): number
	local pos = math.min(math.max(bytePos, 1), #s + 1)
	local len = #s
	while pos <= len and not isWordByte(string.byte(s, pos)) do
		pos = M.nextCharByte(s, pos)
	end
	while pos <= len and isWordByte(string.byte(s, pos)) do
		pos = M.nextCharByte(s, pos)
	end
	return pos
end

-- Text normalization & tokenization -----------------------------------------

-- Mirrors `src/lookup.js`'s normalizeKey: ASCII lowercase, punctuation/spacing
-- folded to single spaces while keeping `+` and `#`.
function M.normalize(text: string): string
	local lowered = string.lower(text)
	local cleaned = lowered:gsub("[^%w+#\128-\255]+", " ")
	return wiki.trim(cleaned)
end

function M.tokens(text: string): { string }
	local norm = M.normalize(text)
	local words: { string } = {}
	local seen: { [string]: boolean } = {}
	for word in norm:gmatch("%S+") do
		if not seen[word] then
			seen[word] = true
			table.insert(words, word)
		end
	end
	return words
end

local function slugOf(id: string): string
	return id:match("([^/]+)$") or id
end

local function startsWith(s: string, prefix: string): boolean
	return prefix ~= "" and string.sub(s, 1, #prefix) == prefix
end

-- Splits `#tag` and `tag:<name>` filter tokens out of `query`, keeping
-- everything else as the free-text search string. Leading `#` is required so
-- names like `c#` remain text.
function M.parseQuery(query: string): ParsedQuery
	local tags: { string } = {}
	local seen: { [string]: boolean } = {}
	local textParts: { string } = {}
	for token in wiki.trim(query):gmatch("%S+") do
		local rawTag = token:match("^#([%w][%w_%-%./]*)$")
			or token:match("^[Tt][Aa][Gg]:([%w][%w_%-%./]*)$")
		if rawTag then
			local lower = string.lower(rawTag)
			if not seen[lower] then
				seen[lower] = true
				table.insert(tags, lower)
			end
		else
			table.insert(textParts, token)
		end
	end
	return {
		text = table.concat(textParts, " "),
		tags = tags,
	}
end

-- Matches all required `#tag` filters against `entry.tags` (exact or 2+ char
-- prefix). Returns 0 if any filter misses, otherwise a tie-break score.
local function matchTagFilters(entry: Info, filters: { string }): number
	if #filters == 0 then
		return 1
	end
	local tags = entry.tags
	if not tags or #tags == 0 then
		return 0
	end
	local total = 0
	for _, wanted in filters do
		local best = 0
		for _, tag in tags do
			local lower = string.lower(tag)
			if lower == wanted then
				best = 200
				break
			elseif #wanted >= 2 and startsWith(lower, wanted) then
				if best < 100 then
					best = 100
				end
			end
		end
		if best == 0 then
			return 0
		end
		total += best
	end
	return total
end

-- Finds case-insensitive literal match ranges in `label`, returning merged
-- 0-based UTF-16 `{ from, to }` pairs.
function M.titleHits(label: string, query: string): { HitRange }
	local trimmed = wiki.trim(query)
	if trimmed == "" or label == "" then
		return {}
	end
	local lowerLabel = string.lower(label)
	local rawRanges: { HitRange } = {}

	local function collectNeedle(needle: string)
		if needle == "" then
			return
		end
		local from = 1
		while from <= #lowerLabel do
			local s, e = string.find(lowerLabel, needle, from, true)
			if not s or not e then
				break
			end
			table.insert(rawRanges, { s, e + 1 })
			from = e + 1
		end
	end

	-- Prefer the whole phrase if it appears literally; otherwise mark each query token.
	local lowerQuery = string.lower(trimmed)
	collectNeedle(lowerQuery)
	if #rawRanges == 0 then
		for word in lowerQuery:gmatch("%S+") do
			if #word >= 2 or #lowerQuery == 1 then
				collectNeedle(word)
			end
		end
	end
	if #rawRanges == 0 then
		for _, word in M.tokens(trimmed) do
			if #word >= 2 then
				collectNeedle(word)
			end
		end
	end
	if #rawRanges == 0 then
		return {}
	end

	table.sort(rawRanges, function(a, b)
		if a[1] ~= b[1] then
			return a[1] < b[1]
		end
		return a[2] < b[2]
	end)

	local merged: { HitRange } = {}
	for _, r in rawRanges do
		local last = merged[#merged]
		if last and r[1] <= last[2] then
			if r[2] > last[2] then
				last[2] = r[2]
			end
		else
			table.insert(merged, { r[1], r[2] })
		end
	end

	local out: { HitRange } = table.create(#merged)
	for i, r in merged do
		out[i] = { M.utf16Offset(label, r[1]), M.utf16Offset(label, r[2]) }
	end
	return out
end

-- True when a `wiki search` snippet is just the entry's own Markdown heading.
local function redundantHeadingSnippet(snippet: string, title: string): boolean
	local heading = snippet:match("^#+%s*(.+)$")
	return heading ~= nil and M.normalize(heading) == M.normalize(title)
end

-- Scores one word against a field's tokenized words: whole word > word prefix >
-- substring (for 3+ char query words, matching `src/lookup.js`).
local function scoreWordInTokens(fieldWords: { string }, word: string, exactPts: number, prefixPts: number, subPts: number): number
	local best = 0
	for _, fw in fieldWords do
		if fw == word then
			return exactPts
		elseif #word >= 2 and startsWith(fw, word) then
			if prefixPts > best then
				best = prefixPts
			end
		elseif #word >= 3 and string.find(fw, word, 1, true) ~= nil then
			if subPts > best then
				best = subPts
			end
		end
	end
	return best
end

-- Scores `entry` against `query` (`rawQuery` already trimmed & lowercased).
-- Returns `(score, matchedAlias)`. Score `0` means no match.
local function scoreEntry(entry: Info, rawQuery: string, normQuery: string, qWords: { string }, remoteHit: SearchHit?): (number, string?)
	local score = 0
	local matchedAlias: string? = nil

	local lowerTitle = string.lower(entry.title)
	local normTitle = M.normalize(entry.title)
	local slug = string.lower(slugOf(entry.id))
	local normSlug = M.normalize(slug)

	-- 1. Whole-query match against title, aliases, slug, id, tags, description.
	if normQuery ~= "" and normTitle == normQuery then
		score += 1000
	elseif startsWith(lowerTitle, rawQuery) or (normQuery ~= "" and startsWith(normTitle, normQuery)) then
		score += 500
	elseif string.find(lowerTitle, rawQuery, 1, true) ~= nil then
		score += 250
	end

	local bestAliasScore = 0
	for _, alias in entry.aliases do
		local lowerAlias = string.lower(alias)
		local normAlias = M.normalize(alias)
		local pts = 0
		if normQuery ~= "" and normAlias == normQuery then
			pts = 900
		elseif startsWith(lowerAlias, rawQuery) or (normQuery ~= "" and startsWith(normAlias, normQuery)) then
			pts = 450
		elseif string.find(lowerAlias, rawQuery, 1, true) ~= nil then
			pts = 220
		end
		if pts > bestAliasScore then
			bestAliasScore = pts
			matchedAlias = alias
		end
	end
	score += bestAliasScore

	if normQuery ~= "" and normSlug == normQuery then
		score += 850
	elseif startsWith(slug, rawQuery) or (normQuery ~= "" and startsWith(normSlug, normQuery)) then
		score += 400
	elseif string.find(string.lower(entry.id), rawQuery, 1, true) ~= nil then
		score += 150
	end

	local tags = entry.tags
	if tags then
		for _, tag in tags do
			local lowerTag = string.lower(tag)
			local normTag = M.normalize(tag)
			if normQuery ~= "" and normTag == normQuery then
				score += 180
				break
			elseif startsWith(lowerTag, rawQuery) or (#rawQuery >= 3 and string.find(lowerTag, rawQuery, 1, true) ~= nil) then
				score += 120
				break
			end
		end
	end

	if #rawQuery >= 2 and string.find(string.lower(entry.description), rawQuery, 1, true) ~= nil then
		score += 100
	end

	-- 2. Token-level scoring (supports multi-word queries like "skynet audit").
	if #qWords > 0 then
		local titleWords = M.tokens(entry.title)
		local aliasWords: { string } = {}
		for _, alias in entry.aliases do
			for _, w in M.tokens(alias) do
				table.insert(aliasWords, w)
			end
		end
		local tagWords: { string } = {}
		if tags then
			for _, tag in tags do
				for _, w in M.tokens(tag) do
					table.insert(tagWords, w)
				end
			end
		end
		local descWords = M.tokens(entry.description)
		local idWords = M.tokens(entry.id)

		local matchedWords = 0
		local tokenScore = 0
		for _, w in qWords do
			local wPts = scoreWordInTokens(titleWords, w, 80, 50, 25)
				+ scoreWordInTokens(aliasWords, w, 65, 40, 20)
				+ scoreWordInTokens(tagWords, w, 45, 25, 12)
				+ scoreWordInTokens(descWords, w, 35, 20, 10)
				+ scoreWordInTokens(idWords, w, 30, 15, 10)
			if wPts > 0 then
				matchedWords += 1
				tokenScore += wPts
			end
		end

		if #qWords == 1 then
			score += tokenScore
		elseif matchedWords == #qWords then
			-- All query words matched across metadata fields.
			score += tokenScore + 160
		elseif remoteHit ~= nil and matchedWords > 0 then
			-- Partial metadata hit confirmed by full-text `wiki search`.
			score += tokenScore
		elseif score > 0 and matchedWords > 0 then
			score += tokenScore
		end
	end

	-- 3. Merge full-text `wiki search` body results.
	if remoteHit then
		if score > 0 then
			score += math.min(remoteHit.score, 40)
		else
			-- Body-only match: always ranks below direct title/alias hits.
			score = math.max(1, remoteHit.score)
		end
	end

	return score, matchedAlias
end

local function isDeprecated(entry: Info): boolean
	return entry.status == "deprecated"
end

local function isSynthesis(entry: Info): boolean
	return M.typeKey(entry.type) == "synthesis"
end

-- Ranks `entries` for `query` (merged with optional `remoteHits` keyed by entry id)
-- and filters to `scope` ("all" or normalized type key). Always computes counts for
-- every scope so the scope column stays accurate.
function M.rankEntries(entries: { Info }, query: string, remoteHits: { [string]: SearchHit }?, scope: string): RankResult
	local parsed = M.parseQuery(query)
	local trimmed = parsed.text
	local rawQuery = string.lower(trimmed)
	local normQuery = M.normalize(trimmed)
	local qWords = M.tokens(trimmed)
	local hasTags = #parsed.tags > 0

	local scopeCounts: { [string]: number } = {}
	local totalMatches = 0
	local matches: { RankedMatch } = {}

	for _, entry in entries do
		local tagScore = matchTagFilters(entry, parsed.tags)
		local score = 0
		local matchedAlias: string? = nil
		local snippet: string? = nil
		local hits: { HitRange } = {}

		if tagScore > 0 then
			if rawQuery == "" then
				score = tagScore
			else
				local remoteHit = if remoteHits then remoteHits[entry.id] else nil
				score, matchedAlias = scoreEntry(entry, rawQuery, normQuery, qWords, remoteHit)
				if score > 0 then
					if hasTags then
						score += tagScore
					end
					hits = M.titleHits(entry.title, trimmed)
					if remoteHit and remoteHit.snippet ~= "" and not redundantHeadingSnippet(remoteHit.snippet, entry.title) then
						snippet = remoteHit.snippet
					end
				end
			end
		end

		if score > 0 then
			local tKey = M.typeKey(entry.type)
			scopeCounts[tKey] = (scopeCounts[tKey] or 0) + 1
			totalMatches += 1

			if scope == "all" or scope == tKey then
				table.insert(matches, {
					entry = entry,
					score = score,
					matchedAlias = matchedAlias,
					snippet = snippet,
					hits = hits,
				})
			end
		end
	end

	table.sort(matches, function(a, b)
		local ad, bd = isDeprecated(a.entry), isDeprecated(b.entry)
		if ad ~= bd then
			return not ad
		end
		if rawQuery ~= "" then
			if a.score ~= b.score then
				return a.score > b.score
			end
			if #a.entry.title ~= #b.entry.title then
				return #a.entry.title < #b.entry.title
			end
		else
			if hasTags and a.score ~= b.score then
				return a.score > b.score
			end
			-- Pin active Synthesis maps at the top when browsing without a text query.
			local asyn, bsyn = isSynthesis(a.entry), isSynthesis(b.entry)
			if asyn ~= bsyn then
				return asyn
			end
		end
		local at, bt = string.lower(a.entry.title), string.lower(b.entry.title)
		if at ~= bt then
			return at < bt
		end
		return a.entry.id < b.entry.id
	end)

	return {
		matches = matches,
		scopeCounts = scopeCounts,
		totalMatches = totalMatches,
	}
end

-- Builds the ordered list of scopes present in `entries` with their live match counts.
function M.buildScopes(entries: { Info }, scopeCounts: { [string]: number }, totalMatches: number): { ScopeSpec }
	local present: { [string]: boolean } = {}
	for _, entry in entries do
		present[M.typeKey(entry.type)] = true
	end

	local scopes: { ScopeSpec } = {
		{ id = "all", label = "All", icon = M.typeIcon("all"), count = totalMatches },
	}
	local added: { [string]: boolean } = { all = true }

	for _, key in CANONICAL_TYPES do
		if present[key] then
			added[key] = true
			table.insert(scopes, {
				id = key,
				label = M.typeLabel(key),
				icon = M.typeIcon(key),
				count = scopeCounts[key] or 0,
			})
		end
	end

	local extras: { string } = {}
	for key in present do
		if not added[key] then
			table.insert(extras, key)
		end
	end
	table.sort(extras)
	for _, key in extras do
		table.insert(scopes, {
			id = key,
			label = M.typeLabel(key),
			icon = M.typeIcon(key),
			count = scopeCounts[key] or 0,
		})
	end

	return scopes
end

return M
