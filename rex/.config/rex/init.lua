-- Bindings mirror kitty/.config/kitty/kitty.conf (kitty-parity; no tmux bindings).

-- prefix
rex.bind("ctrl+a>ctrl+a", "pane.send_key", { key = "ctrl+a" })

-- panes
rex.bind("ctrl+a>s", "pane.split", { direction = "down" })
rex.bind("ctrl+a>v", "pane.split", { direction = "right" })

-- ctrl+h/j/k/l: mirrors kitty's `--when-focus-on var:IS_NVIM` + smart-splits setup.
local TERMINAL = "com.superlogical.terminal"
-- True when the focused terminal's foreground program is (n)vim.
local function is_vim()
  local ok, p = pcall(rex.block.call, TERMINAL, "process", {})
  if not ok or not p then return false end
  local fg = p.foreground
  if not fg then return false end
  local name = fg.name or fg.argv0 or ""
  return name:match("n?vim$") ~= nil
end
local function nav(direction)
  return function()
    if is_vim() then return false end -- key passes through to nvim (smart-splits)
    rex.session.focus_direction{ direction = direction }
    return true
  end
end
rex.bind("ctrl+h", nav("left"))
rex.bind("ctrl+j", nav("down"))
rex.bind("ctrl+k", nav("up"))
rex.bind("ctrl+l", nav("right"))

-- resize
rex.bind("ctrl+a>ctrl+h", "pane.resize", { amount = 3, direction = "left" })
rex.bind("ctrl+a>ctrl+j", "pane.resize", { amount = 3, direction = "down" })
rex.bind("ctrl+a>ctrl+k", "pane.resize", { amount = 3, direction = "up" })
rex.bind("ctrl+a>ctrl+l", "pane.resize", { amount = 3, direction = "right" })

-- tabs
rex.bind("ctrl+a>ctrl+c", "client.tab.new")
rex.bind("ctrl+a>shift+h", "client.tab.previous")
rex.bind("ctrl+a>shift+l", "client.tab.next")
rex.bind("ctrl+a>1", "client.tab.goto", { index = 1 })
rex.bind("ctrl+a>2", "client.tab.goto", { index = 2 })
rex.bind("ctrl+a>3", "client.tab.goto", { index = 3 })
rex.bind("ctrl+a>4", "client.tab.goto", { index = 4 })
rex.bind("ctrl+a>5", "client.tab.goto", { index = 5 })
rex.bind("ctrl+a>6", "client.tab.goto", { index = 6 })
rex.bind("ctrl+a>7", "client.tab.goto", { index = 7 })
rex.bind("ctrl+a>8", "client.tab.goto", { index = 8 })
rex.bind("ctrl+a>9", "client.tab.goto", { index = 9 })

-- pane/tab/config actions
rex.bind("ctrl+a>z", "pane.zoom")
rex.bind("ctrl+a>x", "pane.close")
rex.bind("ctrl+a>r", "client.tab.rename")
rex.bind("ctrl+a>shift+r", "client.config.reload")
rex.bind("ctrl+a>[", "pane.copy_mode.enter")
