" origz autoload — Vim >= 8.2 and Neovim >= 0.9, one small shim.

function! origz#bin() abort
  return get(g:, 'origz_bin', 'origz')
endfunction

function! origz#install() abort
  if executable(origz#bin()) | return 1 | endif
  let l:dir = expand('<sfile>:p:h:h')
  if executable('cargo')
    execute '!cargo install --path ' . shellescape(l:dir)
  else
    echohl ErrorMsg | echo 'origz: install the release binary first (see README)' | echohl None
  endif
  return executable(origz#bin())
endfunction

function! s:term(cmd) abort
  if has('nvim')
    botright split | call termopen(a:cmd) | startinsert
  else
    call term_start(a:cmd, {'curwin': 0, 'term_finish': 'close'})
  endif
endfunction

function! origz#open(account) abort
  if !origz#install() | return | endif
  let l:cmd = [origz#bin()]
  if !empty(a:account) | call add(l:cmd, a:account) | endif
  call s:term(l:cmd)
endfunction

function! origz#accounts() abort
  if !origz#install() | return | endif
  let l:lines = systemlist(origz#bin() . ' ls')
  if has('nvim') && exists('*luaeval')
    call luaeval("vim.ui.select(_A, {prompt='origz account'}, function(c) if c then vim.cmd('Origz ' .. vim.split(c, ' ')[2]) end end)", l:lines)
  else
    let l:choice = inputlist(['origz accounts:'] + map(copy(l:lines), 'v:key + 1 . ". " . v:val'))
    if l:choice > 0 && l:choice <= len(l:lines)
      let l:name = split(l:lines[l:choice - 1])[1]
      call origz#open(l:name)
    endif
  endif
endfunction

function! origz#exec(first, last, args) abort
  if !origz#install() | return | endif
  let l:selection = join(getline(a:first, a:last), "\n")
  let l:parts = split(a:args)
  let l:account = empty(l:parts) ? '' : l:parts[0]
  let l:prompt = join(l:parts[1:], ' ')
  if empty(l:prompt) | let l:prompt = 'Explain this code.' | endif
  let l:full = l:prompt . "\n\n```\n" . l:selection . "\n```"
  let l:out = system(origz#bin() . ' exec ' . shellescape(l:account) . ' ' . shellescape(l:full))
  call s:show(l:out)
endfunction

function! origz#scratch(args) abort
  if !origz#install() | return | endif
  call s:show(system(origz#bin() . ' ' . join(a:args, ' ')))
endfunction

function! s:show(text) abort
  botright new
  setlocal buftype=nofile bufhidden=wipe noswapfile
  call setline(1, split(a:text, "\n"))
endfunction
