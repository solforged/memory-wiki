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
	description: string,
	status: string,
	tier: string,
	stale: boolean | string,
	superseded_by: string?,
	generated_by: string?,
	generated_at: string?,
}

export type RunOptions = {
	timeout_ms: number,
	-- Decode stdout as JSON instead of returning it trimmed.
	json: boolean,
	-- Variables added to the CLI's environment.
	env: { [string]: string }?,
}

-- Folders of default-space entries; a private area can't take these names.
local TYPE_DIRS = { concepts = true, entities = true, projects = true, investigations = true }

-- The ID of the default-space entry at absolute `path` in the wiki at `root`,
-- else nil (private areas, index.md, other files).
function M.entryId(root: string, path: string): string?
	local prefix = root:gsub("/+$", "") .. "/"
	if path:sub(1, #prefix) ~= prefix then
		return nil
	end
	local id = path:sub(#prefix + 1):match("^(.+)%.md$")
	local dir = id and id:match("^([^/]+)/")
	if not id or not dir or not TYPE_DIRS[dir] or id:match("/index$") then
		return nil
	end
	return id
end

M.ENTRY_BLOCK = "memory-wiki.entry"
M.REVIEW_BLOCK = "memory-wiki.review"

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
