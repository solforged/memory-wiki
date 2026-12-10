--!strict
-- The `wiki` CLI for both halves of the plugin.

local M = {}

-- What `wiki list --json` and the other read commands say about an entry.
export type Info = {
	id: string,
	path: string,
	area: string,
	type: string,
	title: string,
	aliases: { string },
	tags: { string }?,
	description: string,
	status: string,
	tier: string,
	stale: boolean | string,
	superseded_by: string?,
	generated_by: string?,
	generated_at: string?,
}

-- What `wiki search --json` returns per hit.
export type SearchHit = Info & {
	score: number,
	snippet: string,
}

export type RunOptions = {
	timeout_ms: number,
	-- Decode stdout as JSON instead of returning it trimmed.
	json: boolean,
	-- Variables added to the CLI's environment.
	env: { [string]: string }?,
}

-- Root-level pages that are never concepts.
local RESERVED_PAGES = {
	index = true,
	log = true,
	now = true,
	README = true,
	AGENTS = true,
	SKILL = true,
	LICENSE = true,
	CONTRIBUTING = true,
	CODE_OF_CONDUCT = true,
}

-- The ID of the default-space entry at absolute `path` in the wiki at `root`,
-- else nil (private areas, dotfiles, index/log/now, or non-concept pages).
function M.entryId(root: string, path: string, privateAreas: { [string]: boolean }?): string?
	local prefix = root:gsub("/+$", "") .. "/"
	if path:sub(1, #prefix) ~= prefix then
		return nil
	end
	local rel = path:sub(#prefix + 1)
	if rel:sub(1, 1) == "." or rel:find("/%.") then
		return nil
	end
	local id = rel:match("^(.+)%.md$")
	if not id or RESERVED_PAGES[id] or id:match("/index$") or id:match("/log$") then
		return nil
	end
	local dir = id:match("^([^/]+)/")
	if dir and privateAreas and privateAreas[dir] then
		return nil
	end
	return id
end

M.ENTRY_BLOCK = "memory-wiki.entry"
M.REVIEW_BLOCK = "memory-wiki.review"
M.SEARCH_BLOCK = "memory-wiki.search"

function M.trim(text: string): string
	return text:match("^%s*(.-)%s*$") or ""
end

-- Runs `wiki <args>`; `done` gets the decoded JSON or trimmed stdout, else an
-- error message, and in the window half a fresh cx.
function M.run(args: { string }, opts: RunOptions, done: (value: any, err: string?, cx: WindowCx?) -> ())
	-- GUI and daemon processes need the login PATH; keep every CLI argument out of shell code.
	local argv = { "/bin/zsh", "-lc", 'exec wiki "$@"', "wiki" }
	for _, arg in args do
		table.insert(argv, arg)
	end
	tern.process.run(argv, { timeout_ms = opts.timeout_ms, env = opts.env }, function(result, cx)
		if result.timed_out then
			done(nil, "The wiki command timed out.", cx)
		elseif result.status ~= 0 then
			local stderr = M.trim(result.stderr)
			done(nil, if stderr ~= "" then stderr else `Wiki exited with status {result.status}.`, cx)
		elseif opts.json then
			local ok, value = pcall(tern.json.decode, result.stdout)
			if ok then
				done(value, nil, cx)
			else
				done(nil, "The wiki CLI did not return valid JSON.", cx)
			end
		else
			done(M.trim(result.stdout), nil, cx)
		end
	end)
end

return M
