import css from './employee-vocational-catalog.module.css';

export function TeamTaskGuide() {
  return (
    <>
      <p>
        为员工启用后，在对话输入框下方开启「团队任务」。员工可以把工作交给账号内的同事。
      </p>
      <dl className={css.pluginFeatures}>
        <dt>委派进度</dt>
        <dd>在原对话里查看受理、排队、执行和结果。</dd>
        <dt>同事各自工作</dt>
        <dd>同事使用自己的人设、工作区、记忆和权限，按账号权限共享文件。</dd>
        <dt>打开同事会话</dt>
        <dd>从进展卡打开同事的独立会话，查看具体过程。</dd>
      </dl>
    </>
  );
}
