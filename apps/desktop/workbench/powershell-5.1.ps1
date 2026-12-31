# Windows PowerShell 5.1 的兼容层：运行前按语法树改写命令，补上 PowerShell 7 才有的三样行为。
# 由 powershell.mjs 读入（去掉整行注释）后拼进命令，只在命令里有相关写法时才带上；任何一步不成就原样运行。
# 1. a && b、a || b：换成按 $? 判断的 if，5.1 不认这两个连接符。
# 2. 传给 .exe 的双引号：5.1 不转义，程序收到的 JSON、提交信息会丢引号、被拆开。已经写成 \" 的不动。
# 3. 单独一条程序命令后的 2>&1：输出本来就合在一起，留着只会把提示包成报错、让成功的命令算失败。
function __flowerArg($value) {
	foreach ($item in $value) {
		if ($item -is [string] -and $item.Contains('"') -and -not $item.Contains('\"')) { $item -replace '(\\*)"', '$1$1\"' } else { $item }
	}
}
function __flowerChain($text) {
	$tokens = $errors = $null
	[void][System.Management.Automation.Language.Parser]::ParseInput($text, [ref]$tokens, [ref]$errors)
	$edits = New-Object System.Collections.ArrayList
	$levels = New-Object System.Collections.Stack
	$level = @{ first = $null; ops = @(); list = $true; plain = $true }
	$ended = $false
	for ($i = 0; $i -lt $tokens.Count; $i++) {
		$token = $tokens[$i]
		$kind = "$($token.Kind)"
		if ($kind -eq 'Comment' -or $kind -eq 'LineContinuation') { continue }
		$closing = $kind -in 'RParen', 'RCurly', 'RBracket'
		if ($closing -or $kind -in 'Semi', 'NewLine', 'EndOfInput') {
			# 连接符后面可以换行再写。
			if ($kind -eq 'NewLine' -and $level.ops.Count -and $level.ops[-1].next -eq $null) { continue }
			if ($level.ops.Count) {
				# 圆括号里、赋值与 if 之类语句里的换不了，交回原文报原来的错。
				if (-not $level.list -or -not $level.plain -or $level.ops[-1].next -eq $null) { return $text }
				$last = $level.ops.Count - 1
				for ($n = 0; $n -le $last; $n++) {
					$op = $level.ops[$n]
					$close = if ($n) { '; $__flowerOk = $? }' } else { '; $__flowerOk = $?' }
					$test = if ($op.and) { '$__flowerOk' } else { '-not $__flowerOk' }
					[void]$edits.Add(@{ at = $op.start; to = $op.end; text = "$close; if ($test) {" })
				}
				[void]$edits.Add(@{ at = $level.end; to = $level.end; text = '; $__flowerOk = $? }' })
				$ended = $levels.Count -eq 0
			} elseif ($level.first -ne $null) { $ended = $false }
			$level.first = $null; $level.ops = @(); $level.plain = $true
			if ($closing -and $levels.Count) { $level = $levels.Pop(); $level.end = $token.Extent.EndOffset }
			continue
		}
		if ($kind -in 'AndAnd', 'OrOr') {
			if ($level.first -eq $null) { return $text }
			$level.ops += @{ start = $token.Extent.StartOffset; end = $token.Extent.EndOffset; and = $kind -eq 'AndAnd'; next = $null }
			continue
		}
		if ($level.first -eq $null) {
			$level.first = $token
			if ($token.TokenFlags -band [System.Management.Automation.Language.TokenFlags]::Keyword) { $level.plain = $false }
		}
		if ($level.ops.Count -and $level.ops[-1].next -eq $null) { $level.ops[-1].next = $token }
		if ($token.TokenFlags -band [System.Management.Automation.Language.TokenFlags]::AssignmentOperator) { $level.plain = $false }
		$level.end = $token.Extent.EndOffset
		if ($kind -in 'LParen', 'AtParen', 'DollarParen', 'LCurly', 'AtCurly', 'LBracket') {
			$levels.Push($level)
			$level = @{ first = $null; ops = @(); list = $kind -in 'AtParen', 'DollarParen', 'LCurly'; plain = $true }
		}
	}
	if (-not $edits.Count) { return $text }
	$script:__flowerChained = $ended
	__flowerApply $text $edits
}
function __flowerApply($text, $edits) {
	# 从后往前改，前面的位置不受影响。
	foreach ($edit in ($edits | Sort-Object { $_.at } -Descending)) { $text = $text.Remove($edit.at, $edit.to - $edit.at).Insert($edit.at, $edit.text) }
	$text
}
function __flowerNative($text) {
	$tokens = $errors = $null
	$tree = [System.Management.Automation.Language.Parser]::ParseInput($text, [ref]$tokens, [ref]$errors)
	# 改写后仍有语法错误：由调用处退回原文，报错才对得上模型写的命令。
	if ($errors.Count) { throw 'parse' }
	$edits = New-Object System.Collections.ArrayList
	foreach ($node in $tree.FindAll({ $args[0] -is [System.Management.Automation.Language.CommandAst] }, $true)) {
		$name = $node.GetCommandName()
		if (-not $name -or (Test-Path -LiteralPath "alias:$name") -or (Test-Path -LiteralPath "function:$name")) { continue }
		$program = Get-Command -Name ([System.Management.Automation.WildcardPattern]::Escape($name)) -CommandType Application -ErrorAction Ignore | Select-Object -First 1
		if (-not $program) { continue }
		if ($node.Redirections.Count -eq 1 -and $node.Parent.PipelineElements.Count -eq 1) {
			$up = $node.Parent.Parent
			while ($up -and $up.GetType().Name -notin 'AssignmentStatementAst', 'SubExpressionAst', 'ParenExpressionAst', 'ArrayExpressionAst', 'ScriptBlockExpressionAst', 'FunctionDefinitionAst') { $up = $up.Parent }
			if (-not $up) {
				$part = $node.Redirections[0]
				if ($part -is [System.Management.Automation.Language.MergingRedirectionAst] -and "$($part.FromStream)" -eq 'Error') { [void]$edits.Add(@{ at = $part.Extent.StartOffset; to = $part.Extent.EndOffset; text = '' }) }
			}
		}
		# 与 PowerShell 7 的 Windows 模式一致：批处理与这几个程序自己解析引号，不转义。
		if ($program.Extension -notin '.exe', '.com' -or $program.Name -in 'cmd.exe', 'find.exe', 'sqlcmd.exe', 'cscript.exe', 'wscript.exe') { continue }
		foreach ($part in @($node.CommandElements | Select-Object -Skip 1)) {
			$kind = $part.GetType().Name
			$from = $part.Extent.StartOffset
			$to = $part.Extent.EndOffset
			if ($kind -eq 'StringConstantExpressionAst') {
				if ("$($part.StringConstantType)" -eq 'BareWord' -or -not $part.Value.Contains('"')) { continue }
				[void]$edits.Add(@{ at = $from; to = $to; text = "'$((__flowerArg $part.Value).Replace("'", "''"))'" })
			} elseif (($kind -eq 'VariableExpressionAst' -and -not $part.Splatted) -or $kind -in 'ExpandableStringExpressionAst', 'ParenExpressionAst', 'SubExpressionAst', 'MemberExpressionAst', 'InvokeMemberExpressionAst', 'IndexExpressionAst') {
				[void]$edits.Add(@{ at = $to; to = $to; text = '))' })
				[void]$edits.Add(@{ at = $from; to = $from; text = '(__flowerArg (' })
			}
		}
	}
	if ($edits.Count) { __flowerApply $text $edits } else { $text }
}
