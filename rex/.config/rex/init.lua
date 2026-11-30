-- Bindings mirror kitty/.config/kitty/kitty.conf (kitty-parity; no tmux bindings).

-- prefix
rex.bind("ctrl+a>ctrl+a", "pane.send_key", { key = "ctrl+a" })

-- panes
rex.bind("ctrl+a>s", "pane.split", { direction = "down" })
rex.bind("ctrl+a>v", "pane.split", { direction = "right" })

rex.bind("ctrl+j", "pane.focus", { direction = "down" })
rex.bind("ctrl+k", "pane.focus", { direction = "up" })
rex.bind("ctrl+h", "pane.focus", { direction = "left" })
rex.bind("ctrl+l", "pane.focus", { direction = "right" })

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
