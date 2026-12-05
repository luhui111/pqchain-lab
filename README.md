# pqchain-lab

项目发起人：**[luhui111](https://github.com/luhui111)**。

源码公开，非商业使用免费。商业使用须事先取得 **luhui111 的书面授权**。[许可全文](LICENSE.md)

pqchain-lab 是一条运行在本机的比特币式实验链。节点离线期间，网络既换了签名算法，又换了主链，它回来后还能把账算对吗？这个项目用三个独立进程重现这一过程。

节点采用未花费交易输出（UTXO）记录谁有权花哪一笔钱，按累计工作量选择分支，并将验证过的区块保存在各自的 SQLite 数据库中。交易从第一块起使用后量子数字签名。节点先接受基于格的 ML-DSA-44，再按预定区块高度迁移到基于哈希的 SLH-DSA-SHA2-128s。

## 本地运行

已在 Node.js 25.8.2 上验证。项目使用 Node 内置的密码库、SQLite 和测试运行器，无需安装依赖。以下命令在仓库根目录运行。

```sh
node pqchain/demo.mjs
node --test pqchain/chain.test.mjs pqchain/forks.test.mjs pqchain/disk-store.test.mjs
```

第一条命令演示普通转账、双签迁移，以及旧算法退役后用预先登记的新钥匙花费旧币。第二条命令测试交易验证、分叉选链和磁盘恢复。

## 三节点崩溃恢复实验

```sh
node pqchain/network-demo.mjs --crash-c --keep
```

C 确认 A 分支上付给 Bob 的 300 枚测试币并写入磁盘，演示程序随后用 SIGKILL 终止 C。B 的分支取得更高累计工作量，旧签名也在 C 离线期间退役。C 重启后从原数据库恢复，向邻居下载缺少的区块，撤销 A 分支的付款和找零。程序逐项核对三个节点最终的七笔未花费输出，并把结果写入本次运行目录的 `crash-reorg.md`。

终端会打印三个节点的本机状态页地址。按 Ctrl+C 可停止这一组进程。项目的验证范围是本机测试币实验，使用预配置邻居和固定挖矿难度。[协议规则与全部实验](pqchain/README.md)

## 反馈与商用授权

个人和企业都可以免费反馈。遇到问题时可直接[报告 Bug](https://github.com/luhui111/pqchain-lab/issues/new?template=bug.yml)，有想法可[提出建议](https://github.com/luhui111/pqchain-lab/issues/new?template=suggestion.yml)。

如需将代码用于商业产品、收费服务或支持商业运营的内部系统，请向 luhui111 [申请商用书面授权](https://github.com/luhui111/pqchain-lab/issues/new?template=commercial-license.yml)。取得明确书面授权后方可商用。

Copyright © 2026 luhui111。
