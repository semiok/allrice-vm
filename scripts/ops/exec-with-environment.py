"""Accept an operator-owned child environment through stdin."""
import json
import os
import sys

node, entry, *arguments = sys.argv[1:]
environment = json.load(sys.stdin)
os.execve(node, [node, entry, *arguments], {
    'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8', **environment,
})
