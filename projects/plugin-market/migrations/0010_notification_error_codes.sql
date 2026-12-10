UPDATE notifications
SET code = replace(code, '-', '_')
WHERE instr(code, '-') > 0;
