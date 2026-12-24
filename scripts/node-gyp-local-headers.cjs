const nodeGypPath = process.env.npm_config_node_gyp;

// npm 会把 --require 注入到它自己起的每个 node 进程里；只有 argv[1] 正是 node-gyp
// 本体时才算「这是 node-gyp 在跑」，这时把 nodedir 指到镜像里已有的头文件目录，
// 省掉离线构建时去 nodejs.org 下载。判不出来只是不注入（node-gyp 自己下载），不会静默通过。
if (nodeGypPath && process.argv[1] === nodeGypPath) {
    process.env.npm_config_nodedir = '/usr/local';
}
