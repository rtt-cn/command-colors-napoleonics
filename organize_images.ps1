# CCN 图片分类整理脚本 v3
$src = "E:\rtt\server\public\Command-and-Colors-Napoleon\ccn\images"
$dest = "E:\rtt\server\public\Command-and-Colors-Napoleon\ccn\images_organized"

# 分类定义 - 按特异性排序（长模式在前，避免短模式误匹配）
$categories = [ordered]@{
    "国家面板" = @(
        "奥地利面板", "法军面板", "普鲁士面板", "沙俄面板",
        "西班牙面板", "英国面板"
    )
    "步兵单位" = @(
        "奥地利线列步兵", "奥地利轻步兵", "奥地利掷弹兵", "奥地利民兵",
        "奥地利边防卫队",
        "法国线列步兵", "法国轻步兵", "法国掷弹兵", "法国民兵",
        "法国老近卫军", "法国青年近卫军",
        "普鲁士线列步兵", "普鲁士轻步兵", "普鲁士掷弹兵",
        "普鲁士近卫掷弹兵", "普鲁士民兵", "普鲁士预备步兵",
        "俄国线列步兵", "俄国轻步兵", "俄国掷弹兵",
        "俄国近卫掷弹兵", "俄国民兵", "俄国近卫轻步兵",
        "西班牙线列步兵", "西班牙轻步兵", "西班牙掷弹兵", "西班牙民兵",
        "英国线列步兵", "英国轻步兵", "英国掷弹兵", "英国近卫掷弹兵",
        "葡萄牙线列步兵", "葡萄牙轻步兵", "葡萄牙民兵",
        "步兵", "来复枪兵", "工兵"
    )
    "骑兵单位" = @(
        "奥地利胸甲骑兵", "奥地利枪骑兵", "奥地利轻骑兵", "奥地利重骑兵",
        "法国近卫轻骑兵", "法国近卫重骑兵",
        "法国胸甲骑兵", "法国枪骑兵", "法国轻骑兵", "法国重骑兵",
        "普鲁士胸甲骑兵", "普鲁士枪骑兵", "普鲁士轻骑兵", "普鲁士重骑兵", "普鲁士民兵骑兵",
        "俄国近卫轻骑兵", "俄国近卫重骑兵",
        "俄国胸甲骑兵", "俄国枪骑兵", "俄国轻骑兵", "俄国重骑兵",
        "俄国哥萨克骑兵", "俄国民兵骑兵",
        "西班牙胸甲骑兵", "西班牙轻骑兵", "西班牙重骑兵",
        "英国近卫重骑兵", "英国轻骑兵", "英国重骑兵",
        "葡萄牙轻骑兵", "葡萄牙重骑兵",
        "骑兵"
    )
    "炮兵单位" = @(
        "奥地利骑炮兵", "奥地利炮兵",
        "法国近卫炮兵", "法国近卫骑炮兵",
        "法国骑炮兵", "法国炮兵",
        "普鲁士骑炮兵", "普鲁士炮兵",
        "俄国近卫炮兵", "俄国近卫骑炮兵",
        "俄国骑炮兵", "俄国炮兵",
        "西班牙炮兵",
        "英国火箭炮", "英国骑炮兵", "英国炮兵",
        "葡萄牙炮兵",
        "炮兵"
    )
    "军官" = @(
        "奥地利将军", "法国将军", "普鲁士将军", "俄国将军",
        "西班牙将军", "英国将军", "葡萄牙将军"
    )
    "战术卡正面" = @(
        "marsh_BayonetCharge(3)", "marsh_CavalryCharge(3)", "marsh_ColdSteel(1)",
        "marsh_CounterAttack(2)", "marsh_Elan(2)", "marsh_FireAndHold(3)",
        "marsh_ForceMarch(4)", "marsh_LaGrandeManoeuvre(2)", "marsh_Leadership(3)",
        "marsh_Rally(2)", "marsh_TakeCommandAny(3)", "marsh_TakeCommandCenter(1)",
        "marsh_TakeCommandLeft(1)", "marsh_TakeCommandRight(1)",
        "刺刀冲锋", "反冲锋2", "反击战术2", "卓越战术2",
        "炮兵部署2", "炮兵战术2", "霰弹炮2",
        "骑兵军官2", "骑兵前进2", "轻步兵突袭2",
        "突破方阵2", "仓促方阵1",
        "步兵激励军官2", "步兵近战军官2", "步兵前进军官", "步兵射击军官2",
        "步兵训练2", "步兵先手战斗", "先手战斗1",
        "军官撤退", "军官激活3", "军官重组3",
        "呼叫预备队2", "坚守军官2", "协同进攻",
        "右线攻击", "右线突击", "右翼试探", "右翼侦察",
        "左线攻击", "左线试探", "左线突击", "左移侦察",
        "中线攻击", "中线突击", "中路试探", "中路侦察",
        "侧翼攻击", "前进", "侦察",
        "军刀", "战场烟幕1", "旗帜", "骰子"
    )
    "战术卡背面" = @(
        "tactic_back", "Icon_AL_Square", "TEC"
    )
    "指挥卡背面" = @(
        "CardMask3b", "CCN dice2v2"
    )
    "地形" = @(
        "Tile_Castle", "Tile_Entrenchments", "Tile_Entrenchments2", "Tile_Entrenchments4",
        "Tile_Forest_entrenchment", "Tile_Forest", "Tile_Hill", "Tile_HillEntrenchments",
        "Tile_HillEntrenchments2", "Tile_HillEntrenchments4", "Tile_HillRugged",
        "Tile_orchard_vineyard", "Tile_SandQuarry", "Tile_Tower", "Tile_Town_Entrenchments",
        "Tile_Town", "Tile_TownWindmill", "Tile_WalledFarm", "Tile_WalledGarden",
        "Church",
        "河流源头", "弯道渡口",
        "直河", "弯河", "左河叉", "右河叉",
        "直桥", "弯桥", "直断桥", "弯断桥",
        "渡口", "湖", "湿地",
        "marsh_back", "marsh_back90"
    )
    "特殊单位" = @(
        "garrison_aus", "garrison_brit", "garrison_fre", "garrison_port",
        "garrison_pru", "garrison_rus", "garrison_spa",
        "guerrilla"
    )
    "标记与图标" = @(
        "法军旗帜数", "反法旗帜数", "手牌面板", "IronWill",
        "mother russia full"
    )
    "地图与场景" = @(
        "1024px-Battle_of_Borodino_1812", "Eylau_cemetery _attack",
        "Talavera v2", "map", "封面"
    )
}

# 确保所有目标文件夹存在
foreach ($cat in $categories.Keys) {
    $catDir = Join-Path $dest $cat
    if (-not (Test-Path $catDir)) {
        New-Item -ItemType Directory -Path $catDir -Force | Out-Null
    }
}

# 收集所有图片文件
$allFiles = Get-ChildItem -Path $src -File | Where-Object { $_.Extension -match '\.(png|jpg|jpeg)$' }
$unclassified = @()
$results = @()
$copiedCount = 0

foreach ($file in $allFiles) {
    $name = [System.IO.Path]::GetFileNameWithoutExtension($file.Name)
    $matched = $false

    foreach ($cat in $categories.Keys) {
        foreach ($pattern in $categories[$cat]) {
            $isGeneric = ($pattern -eq "步兵" -or $pattern -eq "骑兵" -or $pattern -eq "炮兵")
            $isMatch = if ($isGeneric) { $name -eq $pattern } else { $name.StartsWith($pattern) }

            if ($isMatch) {
                $targetDir = Join-Path $dest $cat
                $targetFile = Join-Path $targetDir $file.Name
                Copy-Item -Path $file.FullName -Destination $targetFile -Force
                $copiedCount++
                $results += [PSCustomObject]@{
                    文件名 = $file.Name
                    分类 = $cat
                    原始路径 = $file.FullName
                    目标路径 = $targetFile
                }
                $matched = $true
                break
            }
        }
        if ($matched) { break }
    }

    if (-not $matched) {
        $unclassified += $file.Name
    }
}

Write-Host "=== 整理完成 ==="
Write-Host "已复制文件数: $copiedCount"
Write-Host "未分类文件数: $($unclassified.Count)"
if ($unclassified.Count -gt 0) {
    Write-Host "`n未分类文件列表:"
    $unclassified | ForEach-Object { Write-Host "  - $_" }
}

Write-Host "`n=== 各分类统计 ==="
foreach ($cat in $categories.Keys) {
    $catDir = Join-Path $dest $cat
    if (Test-Path $catDir) {
        $count = (Get-ChildItem -Path $catDir -File).Count
        Write-Host "  ${cat} : ${count} 个文件"
    }
}

$results | Export-Csv -Path "E:\rtt\server\public\Command-and-Colors-Napoleon\ccn\organize_results.csv" -NoTypeInformation -Encoding UTF8
Write-Host "`nCSV结果已保存到: organize_results.csv"
