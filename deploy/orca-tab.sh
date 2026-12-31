#!/bin/bash
# What Bellhop runs in Orca's terminal tabs, as the user "orca". Only these three things, with checked names.
#
#   orca-tab.sh get <owner/name>    copies a repo from Bellhop, or brings the copy up to date
#   orca-tab.sh check <folder>      says whether work in a worktree is saved and pushed
#   orca-tab.sh follow <job>        shows a job's log until the job ends
#
# Bellhop reads the line that starts with BELLHOP=.
set -u
SHARE=${BELLHOP_SHARE:-/srv/bellhop}
answer() { echo "BELLHOP=$1"; }

case ${1:-} in
  get)
    [[ ${2:-} =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ && $2 != */. && $2 != */.. ]] || { answer failed; exit 1; }
    from=$SHARE/repos/$2.git to=$HOME/projects/$2
    # The copy belongs to another user, which git allows only by name.
    git config --global --get-all safe.directory | grep -qxF "$from" || git config --global --add safe.directory "$from"
    if [ -d "$to/.git" ]; then
      git -C "$to" fetch -q origin || { answer failed; exit 1; }
    else
      rm -rf "$to.new"
      mkdir -p "${to%/*}"
      git clone -q "$from" "$to.new" && git -C "$to.new" checkout -q --detach && mv "$to.new" "$to" || { answer failed; exit 1; }
    fi
    # Old copies of Bellhop's branches would get in the way of the newest. Any with work in it stays.
    git -C "$to" for-each-ref --format='%(refname:short)' refs/heads/ | while read -r branch; do
      [ "$(git -C "$to" rev-list --count "$branch" --not --remotes)" != 0 ] || git -C "$to" branch -q -D "$branch" 2>/dev/null
    done
    answer ok
    ;;
  check)
    cd "${2:-/nowhere}" 2>/dev/null || { answer gone; exit; }
    if ! changes=$(git status --porcelain) || ! commits=$(git rev-list --count HEAD --not --remotes); then
      answer failed
    elif [ -n "$changes" ]; then
      answer uncommitted
    elif [ "$commits" != 0 ]; then
      answer unpushed
    else
      answer clean
    fi
    ;;
  follow)
    [[ ${2:-} =~ ^[0-9]+$ ]] || exit 1
    clear
    while IFS= read -r line; do
      printf '%s\n' "$line"
      [[ $line != "-- "* ]] || break
    done < <(exec tail -n +1 -F "$SHARE/logs/job-$2.txt" 2>/dev/null)
    kill $! 2>/dev/null
    ;;
  *) exit 1 ;;
esac
