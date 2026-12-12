" origz.vim — one CLI for all AI agent accounts, from Vim.
if exists('g:loaded_origz') | finish | endif
let g:loaded_origz = 1

command! -nargs=? Origz call origz#open(<q-args>)
command! -nargs=0 OrigzAccounts call origz#accounts()
command! -nargs=* -range OrigzExec call origz#exec(<line1>, <line2>, <q-args>)
command! -nargs=0 OrigzUsage call origz#scratch(['usage'])
command! -nargs=0 OrigzHistory call origz#scratch(['history'])
